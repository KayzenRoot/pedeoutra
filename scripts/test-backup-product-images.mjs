import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { backupProductImages, readProductImageReferences } from './backup-product-images.mjs'

const organization = 'aaaaaaaa-1111-4111-8111-111111111111'
const product = 'bbbbbbbb-2222-4222-8222-222222222222'
const imageName = 'cccccccc-3333-4333-8333-333333333333.png'
const thumbName = 'dddddddd-4444-4444-8444-444444444444.webp'
const photoPath = `${organization}/${product}/${imageName}`
const thumbPath = `${organization}/${product}/${thumbName}`
const apiOrigin = 'https://local-fixture.example'
const photo = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
const thumb = Buffer.from('RIFF0000WEBPfixture')
const bucketPath = '/storage/v1/object'
const folder = (name) => ({ name, id: null, metadata: null })
const file = (name, size) => ({ name, id: name, metadata: { size, eTag: name } })
const fixtureKey = 'test-only-storage-key'

function storageFixture({ root = [folder(organization)], failDownload = false, changedPhoto = false, missingRevision = false } = {}) {
  const calls = []
  const contents = new Map([[photoPath, photo], [thumbPath, thumb]])
  let photoListCount = 0
  const fetchStorage = async (url, options) => {
    const parsed = new URL(url)
    assert.equal(parsed.origin, apiOrigin)
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.authorization, `Bearer ${fixtureKey}`)
    calls.push(parsed.pathname)
    if (parsed.pathname === `${bucketPath}/list/product-images`) {
      assert.equal(options.method, 'POST')
      const { prefix, limit, offset, sortBy } = JSON.parse(options.body)
      assert.deepEqual(sortBy, { column: 'name', order: 'asc' })
      const photoEntry = file(imageName, photo.length)
      if (prefix === `${organization}/${product}` && offset === 0) {
        photoListCount += 1
        photoEntry.metadata.eTag = changedPhoto && photoListCount > 1 ? 'modified' : 'original'
      }
      if (missingRevision) delete photoEntry.metadata.eTag
      const entries = {
        '': root,
        [organization]: [folder(product)],
        [`${organization}/${product}`]: [photoEntry, file(thumbName, thumb.length)],
      }[prefix]
      assert.ok(entries)
      return Response.json(entries.slice(offset, offset + limit))
    }
    assert.ok(parsed.pathname.startsWith(`${bucketPath}/authenticated/product-images/`))
    assert.equal(options.method, 'GET')
    const path = parsed.pathname.slice(`${bucketPath}/authenticated/product-images/`.length)
    assert.ok(contents.has(path))
    if (failDownload) return new Response('unexpected body from provider', { status: 404 })
    return new Response(contents.get(path))
  }
  return { fetchStorage, calls }
}

async function backupFixture(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'pedeoutra-backup-media-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixture = storageFixture(options)
  return {
    directory,
    ...fixture,
    backup: (requiredPaths = new Set()) => backupProductImages({
      apiOrigin,
      serviceRoleKey: fixtureKey,
      backupDirectory: directory,
      fetchStorage: fixture.fetchStorage,
      pageSize: 1,
      requiredPaths,
    }),
  }
}

test('pagina os diretórios, salva originais e miniaturas e registra checksums', async (t) => {
  const { directory, calls, backup } = await backupFixture(t)
  assert.equal(await backup(), 2)
  const manifest = JSON.parse(await readFile(join(directory, 'storage-manifest.json'), 'utf8'))
  assert.deepEqual(manifest, {
    version: 1,
    bucket: 'product-images',
    objects: [[photoPath, photo], [thumbPath, thumb]].map(([path, bytes]) => ({
      path,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })),
  })
  assert.deepEqual(await readFile(join(directory, 'product-images', ...photoPath.split('/'))), photo)
  assert.deepEqual(await readFile(join(directory, 'product-images', ...thumbPath.split('/'))), thumb)
  const listingPath = `${bucketPath}/list/product-images`
  assert.ok(calls.filter((path) => path === listingPath).length >= 7)
})

test('aceita bucket vazio e registra inventário vazio', async (t) => {
  const { directory, backup } = await backupFixture(t, { root: [] })
  assert.equal(await backup(), 0)
  const manifest = JSON.parse(await readFile(join(directory, 'storage-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.objects, [])
})

test('interrompe o backup se o inventário contiver nome fora do formato do aplicativo', async (t) => {
  const { directory, calls, backup } = await backupFixture(t, { root: [folder('unknown-folder')] })
  await assert.rejects(backup, /Caminho de Storage incompatível/)
  assert.equal(calls.length, 1)
  await assert.rejects(readFile(join(directory, 'storage-manifest.json')), { code: 'ENOENT' })
})

test('interrompe se um objeto desaparecer entre a listagem e o download', async (t) => {
  const { directory, backup } = await backupFixture(t, { failDownload: true })
  await assert.rejects(backup, /Download de Storage falhou \(HTTP 404\)/)
  await assert.rejects(readFile(join(directory, 'storage-manifest.json')), { code: 'ENOENT' })
})

test('interrompe se uma foto mudar sem alteração de tamanho', async (t) => {
  const { directory, backup } = await backupFixture(t, { changedPhoto: true })
  await assert.rejects(backup, /Inventário de Storage mudou/)
  await assert.rejects(readFile(join(directory, 'storage-manifest.json')), { code: 'ENOENT' })
})

test('interrompe se Storage não informar uma versão verificável', async (t) => {
  const { directory, backup } = await backupFixture(t, { missingRevision: true })
  await assert.rejects(backup, /Objeto de Storage sem identificação de versão/)
  await assert.rejects(readFile(join(directory, 'storage-manifest.json')), { code: 'ENOENT' })
})

test('valida a cobertura das fotos da tabela product_images do dump', async (t) => {
  const { directory, backup } = await backupFixture(t)
  const dump = join(directory, 'data.sql')
  const missingPath = `${organization}/${product}/eeeeeeee-5555-4555-8555-555555555555.png`
  const rows = [
    'COPY "public"."product_images" ("id", "thumb_path", "storage_path") FROM stdin;',
    `row-1\t${thumbPath}\t${photoPath}`,
    ['row-2', String.raw`\N`, missingPath].join('\t'),
    String.raw`\.`,
  ]
  await writeFile(dump, `${rows.join('\n')}\n`)
  const references = await readProductImageReferences(dump)
  assert.deepEqual(references, new Set([photoPath, thumbPath, missingPath]))
  await assert.rejects(() => backup(references), /Foto referenciada pelo banco está ausente/)
  await assert.rejects(readFile(join(directory, 'storage-manifest.json')), { code: 'ENOENT' })
  await writeFile(dump, rows.slice(0, -1).join('\n'))
  await assert.rejects(() => readProductImageReferences(dump), /incompleto/)
})
