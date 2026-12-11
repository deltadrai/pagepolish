// Small JSON-file persistence for reviews and processed comment keys.
import fs from 'node:fs';
import path from 'node:path';

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(file) {
    this.file = file;
    const data = readJson(file, {});
    this.reviews = data.reviews || {};
    // Comment revisions already handed to the agent: "<id>:<updatedAt>:<replies>".
    this.processed = data.processed || {};
  }

  save() {
    // Keep the processed list bounded; the oldest entries go first.
    const keys = Object.keys(this.processed);
    if (keys.length > 5000) {
      keys.sort((a, b) => this.processed[a] - this.processed[b]);
      for (const key of keys.slice(0, keys.length - 5000)) delete this.processed[key];
    }
    writeJson(this.file, { reviews: this.reviews, processed: this.processed });
  }
}
