import { browserFile } from '../input/browser-file'
import type { VirtualFile } from '../input/virtual-file'

// Only a fresh picker selection may opt into local DOM decoding. Archive and
// arbitrary VirtualFile implementations have no associated media URL source.
const originals = new WeakMap<VirtualFile, File>()
export function localVideo(file: File) {
  const virtual = browserFile(file)
  originals.set(virtual, file)
  return virtual
}
export const originalVideo = (file: VirtualFile) => originals.get(file)
