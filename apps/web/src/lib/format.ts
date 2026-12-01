const timestampFormatter = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
})

const historyDateFormatter = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
})

const shortDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
})

export function formatTimestamp(value: string): string {
  const date = new Date(value)

  if (Number.isNaN(date.getTime())) {
    return 'an unknown time'
  }

  return timestampFormatter.format(date)
}

export function formatHistoryDate(value: string): string {
  const date = new Date(`${value}T12:00:00Z`)

  if (Number.isNaN(date.getTime())) {
    return 'Unknown date'
  }

  return historyDateFormatter.format(date)
}

export function formatShortDate(value: string | undefined): string {
  if (!value) {
    return 'Unknown date'
  }

  const date = new Date(`${value}T12:00:00Z`)

  if (Number.isNaN(date.getTime())) {
    return 'Unknown date'
  }

  return shortDateFormatter.format(date)
}
