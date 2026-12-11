// Test-only preload for test/soak.mjs (node --expose-gc --require …): every
// 2 s, a full garbage collection, then the heap in use is written to
// SOAK_PROBE_FILE. Heap after a full GC is what a leak makes grow; resident
// memory alone mostly shows when the collector last ran.
const fs = require('node:fs');
const file = process.env.SOAK_PROBE_FILE;
if (file && global.gc) {
  setInterval(() => {
    global.gc();
    const m = process.memoryUsage();
    fs.writeFileSync(file, JSON.stringify({ heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers, rss: m.rss }));
  }, 2000).unref();
}
