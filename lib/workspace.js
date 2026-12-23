import { realpath } from 'node:fs/promises'
import path from 'node:path'

export async function workspaceDirectory(requested, boundary) {
  const [target, root] = await Promise.all([realpath(requested), realpath(boundary)])
  const relative = path.relative(root, target)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('cwd must be inside the current DSH Session working directory')
  }
  return target
}
