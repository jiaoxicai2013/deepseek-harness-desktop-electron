import { join } from 'node:path'

export interface DataDirs {
  userData: string
  dshHome: string
  profilesDir: string
  sessionsRoot: string
  logsDir: string
  credentialsFile: string
  windowStateFile: string
}

/** 纯函数：给定 Electron userData 目录推导全部数据路径（不触碰 fs/app）。 */
export function resolveDataDirs(userData: string): DataDirs {
  const dshHome = join(userData, 'dsh')
  return {
    userData,
    dshHome,
    profilesDir: join(dshHome, 'profiles'),
    sessionsRoot: join(dshHome, 'sessions'),
    logsDir: join(userData, 'logs'),
    credentialsFile: join(dshHome, '.credentials.enc.json'),
    windowStateFile: join(userData, 'window-state.json'),
  }
}
