import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const BUCKET = 'product-images'
const MAX_OBJECT_BYTES = 5 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const IMAGE_EXTENSION = /\.(?:jpg|jpeg|png|webp)$/

class BackupError extends Error {}

async function request(fetchApi, url, options, operation) {
  let response
  try {
    response = await fetchApi(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new BackupError(`${operation} falhou na conexão.`)
  }
  if (!response.ok) throw new BackupError(`${operation} falhou (HTTP ${response.status}).`)
  return response
}

async function getObjectInventory(fetchStorage, listUrl, headers, pageSize) {
  const prefixes = ['']
  const objects = new Map()
  for (const prefix of prefixes) {
    const depth = prefix ? prefix.split('/').length : 0
    for (let offset = 0; ; offset += pageSize) {
      const response = await request(fetchStorage, listUrl, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ prefix, limit: pageSize, offset, sortBy: { column: 'name', order: 'asc' } }),
      }, 'Listagem de Storage')
      const entries = await response.json()
      if (!Array.isArray(entries) || entries.length > pageSize) {
        throw new BackupError('Listagem de Storage retornou um inventário inválido.')
      }
      for (const entry of entries) {
        if (typeof entry?.name !== 'string') {
          throw new BackupError('Listagem de Storage retornou um nome inválido.')
        }
        const name = entry.name
        const path = prefix ? `${prefix}/${name}` : name
        if (depth < 2 && entry.id === null && UUID.test(name)) {
          if (prefixes.includes(path)) throw new BackupError('Listagem de Storage repetiu um diretório.')
          prefixes.push(path)
          continue
        }
        const extension = name.match(IMAGE_EXTENSION)?.[0]
        if (depth !== 2 || !entry.id || !extension || !UUID.test(name.slice(0, -extension.length))) {
          throw new BackupError('Caminho de Storage incompatível com o catálogo.')
        }
        const size = entry.metadata?.size
        if (!Number.isSafeInteger(size) || size < 1 || size > MAX_OBJECT_BYTES || objects.has(path)) {
          throw new BackupError('Tamanho ou duplicidade inválida no inventário de Storage.')
        }
        const eTag = entry.metadata.eTag
        const updatedAt = entry.updated_at
        let revision
        if (typeof eTag === 'string' && eTag.trim()) {
          revision = eTag
        } else if (typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))) {
          revision = updatedAt
        } else {
          throw new BackupError('Objeto de Storage sem identificação de versão.')
        }
        objects.set(path, { size, revision })
      }
      if (entries.length < pageSize) break
    }
  }
  return objects
}

export async function readProductImageReferences(dumpFile) {
  const input = createReadStream(dumpFile)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const paths = new Set()
  let columns
  let photo
  let thumb
  try {
    for await (const line of lines) {
      if (!columns) {
        const header = /^COPY "public"\."product_images" \((.+)\) FROM stdin;$/.exec(line)
        if (!header) continue
        columns = header[1].split(', ')
        photo = columns.indexOf('"storage_path"')
        thumb = columns.indexOf('"thumb_path"')
        if (photo === -1 || thumb === -1) {
          throw new BackupError('O dump não contém as colunas de mídia esperadas.')
        }
        continue
      }
      if (line === '\\.') return paths
      const fields = line.split('\t')
      if (fields.length !== columns.length || !fields[photo] || fields[photo] === '\\N') {
        throw new BackupError('Referência de mídia inválida no dump.')
      }
      paths.add(fields[photo])
      if (fields[thumb] !== '\\N') paths.add(fields[thumb])
    }
    throw new BackupError('O inventário de fotos do dump está incompleto.')
  } finally {
    lines.close()
    input.destroy()
  }
}

export async function backupProductImages({
  apiOrigin,
  serviceRoleKey,
  backupDirectory,
  fetchStorage = fetch,
  pageSize = 100,
  requiredPaths = new Set(),
}) {
  const storageUrl = `${apiOrigin}/storage/v1/object`
  const listUrl = `${storageUrl}/list/${BUCKET}`
  const headers = { authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey }
  const inventory = await getObjectInventory(fetchStorage, listUrl, headers, pageSize)
  for (const path of requiredPaths) {
    if (!inventory.has(path)) throw new BackupError('Foto referenciada pelo banco está ausente no Storage.')
  }
  const bucketDirectory = join(backupDirectory, BUCKET)
  await mkdir(bucketDirectory, { mode: 0o700 })
  const objects = []
  for (const path of [...inventory.keys()].sort()) {
    const segments = path.split('/')
    const objectUrl = `${storageUrl}/authenticated/${BUCKET}/${segments.map(encodeURIComponent).join('/')}`
    const response = await request(fetchStorage, objectUrl, { method: 'GET', headers }, 'Download de Storage')
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length !== inventory.get(path).size) {
      throw new BackupError('Tamanho do objeto mudou durante o backup.')
    }

    const file = join(bucketDirectory, ...segments)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
    objects.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }

  const finalInventory = await getObjectInventory(fetchStorage, listUrl, headers, pageSize)
  const changed = objects.some(({ path, bytes }) => {
    const current = finalInventory.get(path)
    return current?.size !== bytes || current.revision !== inventory.get(path).revision
  })
  if (finalInventory.size !== inventory.size || changed) {
    throw new BackupError('Inventário de Storage mudou durante o backup.')
  }
  const manifest = { version: 1, bucket: BUCKET, objects }
  await writeFile(join(backupDirectory, 'storage-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  })
  return objects.length
}

async function main() {
  const [project, backupDirectory] = process.argv.slice(2)
  const accessToken = process.env.SUPABASE_ACCESS_TOKEN
  if (!/^[a-z0-9]{20}$/.test(project ?? '') || !backupDirectory || !accessToken) {
    console.error('Exportação de Storage requer projeto, diretório de backup e SUPABASE_ACCESS_TOKEN.')
    process.exitCode = 1
    return
  }

  try {
    const response = await request(fetch, `https://api.supabase.com/v1/projects/${project}/api-keys?reveal=true`, {
      headers: { authorization: `Bearer ${accessToken}` },
    }, 'Consulta de credencial de Storage')
    const keys = await response.json()
    const serviceRoleKey = Array.isArray(keys) && keys.find((key) => key?.name === 'service_role')?.api_key
    if (typeof serviceRoleKey !== 'string' || serviceRoleKey.length === 0) {
      console.error('A API do projeto não disponibilizou a credencial de Storage para o backup.')
      process.exitCode = 1
      return
    }
    const count = await backupProductImages({
      apiOrigin: `https://${project}.supabase.co`,
      serviceRoleKey,
      backupDirectory,
      requiredPaths: await readProductImageReferences(join(backupDirectory, 'data.sql')),
    })
    console.log(`Storage verificado: ${count} objetos.`)
  } catch (error) {
    console.error(error instanceof BackupError ? error.message : 'Exportação de Storage falhou.')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
