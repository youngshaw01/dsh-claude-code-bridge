import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function statePathFor(profileDir) {
  return path.join(profileDir, '.plugin-state', 'claude-code-bridge', 'runtime.json')
}

export async function writeState(file, state) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
}

export async function readState(file) {
  const value = JSON.parse(await readFile(file, 'utf8'))
  if (value?.version !== 1) throw new Error('unsupported bridge state version')
  return value
}

export async function removeState(file, token) {
  try {
    const current = await readState(file)
    if (current.token !== token) return
    await unlink(file)
  } catch (cause) {
    if (cause?.code !== 'ENOENT') throw cause
  }
}
