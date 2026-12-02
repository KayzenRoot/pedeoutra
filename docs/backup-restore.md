# Backup e Restore

## Estado observado em 2 de dezembro de 2026

- Projeto Supabase: `waygtbclkxklexnabwvj`, região East US/Ohio, plano **Free**.
- Free **não possui PITR**. O keepalive diário reduz o risco de pausa, mas não é
  backup.
- `npm run test:restore` prova export/restore com dados sintéticos em ambiente
  isolado (contagens e checksums idênticos).
- O backup lógico do GitHub Actions voltou a exportar o banco e o Auth após a
  rotação de `SUPABASE_ACCESS_TOKEN`, com acesso de leitura ao pooler IPv4.
  A execução manual [46786453804](https://github.com/KayzenRoot/pedeoutra/actions/runs/46786453804)
  publicou o arquivo cifrado, com SHA-256 conferido e retenção de 30 dias.
- A evidência de continuidade em produção ainda exige execução agendada bem-sucedida,
  recuperação da chave em cofre, restauração isolada do arquivo de produção com Auth
  e fotos, medição de perda e tempo de recuperação e aceite da ADR-009.

## Opções e custos

| Opção | Custo | RPO | RTO estimado | Retenção | Residência |
| --- | --- | --- | --- | --- | --- |
| Free + export manual | US$ 0 | desde o último export | ~1–2h + validação | definir (30–90 dias off-site) | Ohio |
| Pro diário | US$ 25/mês | até 24h | ~1–2h (depende do tamanho) | 7 dias | Ohio |
| Pro + PITR | +US$ 100/mês | até 2 min | depende do banco; projeto indisponível durante restore | 7 dias | Ohio |
| Pro em `sa-east-1` | US$ 25/mês + migração | até 24h | ~1–2h | 7 dias | São Paulo |

Referências oficiais: página de preços Supabase e guia de backups/PITR. A região
`sa-east-1` existe, mas migrar exige recriar projeto, chaves, Auth, secrets,
Edge Functions e webhook Asaas, com janela e novo smoke.

## Backup automático criptografado (2026-11-16)

O workflow em produção foi configurado para 06:00 UTC (03:00 em
America/Sao_Paulo) e aceita disparo manual na `main`. A alteração proposta
move o horário para 06:27 UTC (03:27 em America/Sao_Paulo), fora do início da
hora, quando há maior chance de atraso no Actions.

1. Linka o projeto de produção com `SUPABASE_ACCESS_TOKEN` e
   `SUPABASE_DB_PASSWORD` (GitHub Secrets).
2. Exporta schema público, schema `auth` e dados.
3. Compacta e cifra com GPG AES-256 usando `BACKUP_PASSPHRASE` (GitHub Secret).
4. Publica o artefato cifrado + SHA-256 com retenção de **30 dias**.

Os secrets de produção são `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD` e
`BACKUP_PASSPHRASE`. A cópia local da frase secreta indicada no registro de
16/11 não foi encontrada em 02/12. O operador deve confirmar acesso ao cofre
de recuperação e registrar quem pode recuperar a chave antes da homologação.
Mantenha a frase secreta, os dumps e os arquivos decifrados fora do repositório
e dos logs.

Teste real: run `43908416616` concluído; artefato baixado, SHA-256 validado e
GPG decifrado com sucesso; arquivos decifrados removidos. Evidência:
`evidence/PDA-V2-BACKUP-AUTOMATION.md`.

### Alteração proposta na exportação

- O CLI fica fixado em 3.5.0. O workflow usa o token atual, restrito ao projeto,
  com as permissões de leitura do pooler e de chaves da API que o CLI requer.
  O exportador de Storage consulta a chave `service_role` em memória e só envia
  requisições de listagem e leitura ao bucket privado `product-images`.
  Programar a renovação do token antes do vencimento. O token usado na
  recuperação operacional de 1º/12 tem validade de sete dias.
- O arquivo inclui `backup/storage-manifest.json` com o caminho, o tamanho e
  o SHA-256 de cada objeto. Originais e miniaturas são preservados em
  `backup/product-images/`. Uma falha de download, alteração detectada no
  inventário ou referência do dump sem objeto no Storage interrompe a publicação.
- Os binários passam pela API de Storage. O novo `data.sql` exclui
  `storage.objects` porque a API recria os registros de objeto no destino, com
  os binários presentes. O dump também exclui as tabelas gerenciadas de
  vetores do Storage, que o PedeOutra não usa, conforme o guia de recuperação
  do Supabase. [Guia do Supabase](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
- Os dumps ficam em diretório temporário do runner. O tar é enviado direto
  ao GPG. O job reabre o arquivo com GPG e confere a leitura do tar antes de
  publicar somente o arquivo cifrado e seu SHA-256.
- O `release-health` consulta o último backup agendado bem-sucedido e sinaliza
  falha se estiver ausente ou tiver mais de 24 horas. O GitHub pode atrasar os
  agendamentos. O operador do repositório deve conferir o run de backup e
  tratar a falha assim que o alerta aparecer. A janela de alerta é operacional
  e a aprovação do RPO e RTO segue na ADR-009.

Em um diretório privado, confira o SHA-256 e decifre o artefato.

```bash
set -euo pipefail
umask 077
gh run download "$BACKUP_RUN_ID" -n "pedeoutra-backup-$BACKUP_RUN_ID"
sha256sum -c backup.tar.gz.gpg.sha256
gpg --decrypt --batch --pinentry-mode loopback --passphrase-fd 3 \
  backup.tar.gz.gpg 3<<<"$BACKUP_PASSPHRASE" | tar -xzf -
```

Depois seguir a seção “Restore (ambiente isolado)”. O backup lógico diário
tem janela nominal de 24 horas. A idade do último backup recuperável é a
evidência da perda potencial, inclusive quando um agendamento atrasa ou falha.
A decisão de continuidade para lançamento pago segue na ADR-009.

## Backup manual (quando aprovado)

Confirmar o SHA do workflow homologado na `main` e o destino off-site
autorizado. A versão anterior à inclusão de Storage gera backup lógico
de banco e Auth. Após a homologação da versão com Storage, o mesmo disparo
inclui as fotos e o manifesto.

```bash
gh workflow run backup.yml --repo KayzenRoot/pedeoutra --ref main
```

1. Disparar o workflow em horário de baixa atividade e registrar o ID do run.
2. Confirmar que o run terminou com sucesso. Baixar o artefato pelo ID e
   verificar o SHA-256 antes de guardar a cópia cifrada no destino aprovado.
3. Registrar data, tamanho, SHA-256, operador e retenção.
4. Testar a restauração trimestralmente em ambiente isolado.
5. Excluir as cópias conforme a retenção aprovada.

## Restore (ambiente isolado)

1. Preparar uma instância Supabase de teste vazia e isolada, com Postgres,
   Auth e Storage compatíveis. Confirmar o destino antes de executar qualquer
   importação. Desligar integrações externas e usar chaves do ambiente de teste.
2. Após conferir o SHA-256 e decifrar o arquivo em diretório privado, importar o
   schema da aplicação e os dados com `psql` e `ON_ERROR_STOP=1`, em uma transação.
   Usar o schema do dump como fonte do schema da aplicação e o
   `auth-schema.sql` para avaliar compatibilidade com o Auth do destino.
   Na sessão da carga, aplicar `SET session_replication_role = replica` depois
   do schema para importar tabelas com chaves estrangeiras circulares.
3. Comparar as contagens e checksums de Auth, organizações, vínculos, pedidos,
   assinaturas e metadados das fotos. Fazer login e validar o isolamento entre
   duas organizações com contas de teste.
4. Conferir o SHA-256 de cada objeto com `storage-manifest.json`, enviar pelo
   Storage ao bucket privado vazio e ler novamente do destino para comparar o
   hash. Validar que cada `storage_path` e `thumb_path` do banco restaurado
   está no manifesto e que uma foto restaurada pode ser acessada pelo fluxo
   autorizado. Arquivos anteriores à inclusão do Storage exigem uma cópia
   separada dos binários.
5. Registrar o ID e a idade do backup usado, o tempo até o fim do teste e
   as verificações feitas, sem dados pessoais em logs. Eliminar a cópia de
   teste conforme a política aprovada.

`npm run test:restore` verifica o banco com fixtures. Os testes do exportador
de mídia rodam com `node --test scripts/test-backup-product-images.mjs`.

## RPO/RTO e LGPD

- Sem backup automático, o RPO é indefinido; não declarar continuidade de
  produção no Free.
- Pro diário: RPO de até 24h. PITR: RPO de até 2 minutos, conforme documentação
  Supabase.
- RTO deve ser medido no primeiro restore real de produção; meta operacional de
  1–2h para um banco pequeno.
- Backups podem reter dados excluídos; solicitações LGPD devem considerar a
  retenção dos backups e ser registradas manualmente.
- Nenhum dado real deve ser destruído durante testes de restore.
