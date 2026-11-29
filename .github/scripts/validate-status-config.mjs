import { pathToFileURL } from 'node:url'

import config from '../../config/pulse.config.ts'
import { parseStatusConfig } from '../../packages/schema/src/index.ts'

export function validateCheckedInStatusConfig() {
  return parseStatusConfig(config)
}

export function getCheckedInServiceIds() {
  return validateCheckedInStatusConfig().services.map(({ id }) => id)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const checkedInConfig = validateCheckedInStatusConfig()
  if (process.argv.includes('--service-ids')) {
    console.log(JSON.stringify(checkedInConfig.services.map(({ id }) => id)))
  } else {
    console.log('Checked-in status config is valid')
  }
}
