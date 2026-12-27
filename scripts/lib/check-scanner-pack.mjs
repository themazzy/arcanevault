import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createReprintIndex } from '../../src/scanner/reprintIndex.js'
import { HashPackStore } from '../../src/scanner/hashPack.js'

// Validate the files that will actually ship, including any re-encoded
// chunks. A weekly refresh may add faces, never lose or rewrite old ones.
export function checkScannerPack(directory, previous = new Map(), added = 0) {
  const manifest = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'))
  assert.equal(manifest.hashVersion, 7)
  assert.equal(manifest.formatVersion, 2)
  assert.ok(manifest.chunks.length > 0)
  const store = new HashPackStore()
  for (const meta of manifest.chunks) {
    assert.match(meta.file, /^pack-v7-\d+-[a-f0-9]{10}\.bin$/)
    const bytes = readFileSync(path.join(directory, meta.file))
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.equal(digest, meta.sha256, meta.file)
    assert.ok(meta.file.endsWith('-' + digest.slice(0, 10) + '.bin'))
    assert.equal(bytes.byteLength, meta.bytes)
    const chunk = store.appendChunkBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    assert.equal(chunk.hashVersion, manifest.hashVersion)
    assert.equal(chunk.formatVersion, manifest.formatVersion)
    assert.ok(chunk.count > 0 && chunk.count === meta.count, meta.file)
  }
  assert.equal(store.count, manifest.totalCount)
  if (manifest.reprints) {
    const { file, bytes, sha256 } = manifest.reprints
    assert.match(file, /^reprints-[a-f0-9]{10}\.bin$/)
    const data = readFileSync(path.join(directory, file))
    assert.equal(file, 'reprints-' + sha256.slice(0, 10) + '.bin')
    assert.equal(createHash('sha256').update(data).digest('hex'), sha256)
    assert.equal(data.byteLength, bytes)
    createReprintIndex(data.buffer.slice(data.byteOffset, data.byteOffset + bytes), store.count)
  }
  if (previous.size) assert.equal(store.count, previous.size + added)

  const rows = new Map()
  let index = 0
  for (const { id, face } of store.entries()) {
    const key = id + '|' + face
    assert.ok((face === 0 || face === 1) && !rows.has(key), 'Invalid or duplicate face ' + key)
    const { name, setCode, collNum, flavorName } = store.getCardPublic(index, null)
    assert.ok(name && setCode && collNum, 'Missing print information for ' + key)
    const { chunk, local } = store.locate(index++)
    const digest = createHash('sha256').update(JSON.stringify([name, setCode, collNum, flavorName]))
    for (const words of [chunk.luma, chunk.color, chunk.full]) {
      digest.update(words.subarray(local * 8, local * 8 + 8))
    }
    rows.set(key, digest.digest('hex'))
  }
  for (const [key, digest] of previous) assert.equal(rows.get(key), digest, 'Changed or lost ' + key)
  console.log('Validated ' + rows.size + ' scanner fingerprints.')
  return rows
}
