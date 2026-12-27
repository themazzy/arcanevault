import os from 'node:os'
import path from 'node:path'

// Scratch folder for card images, rendered photos and edge samples.
export const WORK = process.env.CAMERAX_EDGES_DIR ?? path.join(os.tmpdir(), 'camerax-edges')
