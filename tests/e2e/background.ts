import type { ElectronApplication } from '@playwright/test'

export async function runInBackground(app: ElectronApplication) {
  if (process.env.YITUO_E2E_BACKGROUND !== '1' || process.platform !== 'darwin') return
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.webContents.setBackgroundThrottling(false)
    win.setIgnoreMouseEvents(true)
    win.setOpacity(0)
    win.setFocusable(false)
  })
}
