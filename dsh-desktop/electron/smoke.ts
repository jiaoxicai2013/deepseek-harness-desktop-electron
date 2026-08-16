import { app } from 'electron'
import { createRequire } from 'node:module'
app.whenReady().then(() => {
  try {
    const require = createRequire(import.meta.url)
    const { DatabaseSync } = require('node:sqlite')
    new DatabaseSync(':memory:')
    console.log('SMOKE sqlite-ok node=' + process.versions.node)
  } catch (e) {
    console.log('SMOKE sqlite-missing: ' + String(e))
  }
  app.quit()
})
