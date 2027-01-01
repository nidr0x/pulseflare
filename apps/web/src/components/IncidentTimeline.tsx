import { formatDuration, type IncidentRecord, type MaintenanceRecord, type PublicServiceOption, type SnapshotLoadState } from '../lib/api'
import { formatTimestamp } from '../lib/format'

export type IncidentStatusFilter = 'all' | 'open' | 'resolved'
export type IncidentImpactFilter = 'all' | 'minor' | 'major'

type IncidentTimelineProps = {
  incidents: IncidentRecord[]
  maintenance?: MaintenanceRecord[]
  selectedService?: string
  selectedStatus?: IncidentStatusFilter
  selectedImpact?: IncidentImpactFilter
  title?: string
  eyebrow?: string
  maxEntries?: number
  services?: PublicServiceOption[]
  loadState?: SnapshotLoadState
  onRetry?: () => void
}

type TimelineEntry =
  | (IncidentRecord & { entryType: 'incident'; sortAt: string })
  | ({
      id: string
      title: string
      status: MaintenanceRecord['status']
      impact: 'maintenance'
      startedAt: string
      resolvedAt?: string
      summary: string
      services: string[]
      entryType: 'maintenance'
      sortAt: string
    })

function matchesService(services: string[], selectedService: string | undefined): boolean {
  if (!selectedService || selectedService === 'all' || services.length === 0) {
    return true
  }

  return services.includes(selectedService)
}

export function filterEntriesByService<T extends { services: string[] }>(
  entries: T[],
  selectedService: string | undefined
): T[] {
  return entries.filter((entry) => matchesService(entry.services, selectedService))
}

export function filterIncidents(
  incidents: IncidentRecord[],
  filters: {
    service?: string
    status?: IncidentStatusFilter
    impact?: IncidentImpactFilter
  }
): IncidentRecord[] {
  return filterEntriesByService(incidents, filters.service).filter((incident) => {
    if (filters.status && filters.status !== 'all' && incident.status !== filters.status) {
      return false
    }

    if (filters.impact && filters.impact !== 'all' && incident.impact !== filters.impact) {
      return false
    }

    return true
  })
}

function getMaintenanceSortAt(entry: MaintenanceRecord): string {
  if (entry.status === 'completed') {
    return entry.end ?? entry.start
  }

  return entry.start
}

export function mergeTimelineEntries(
  incidents: IncidentRecord[],
  maintenance: MaintenanceRecord[]
): TimelineEntry[] {
  return [
    ...incidents.map((incident) => ({
      ...incident,
      entryType: 'incident' as const,
      sortAt: incident.startedAt,
    })),
    ...maintenance.map((entry) => ({
      id: entry.id,
      title: entry.title,
      status: entry.status,
      impact: 'maintenance' as const,
      startedAt: entry.start,
      resolvedAt: entry.status === 'completed' ? entry.end : undefined,
      summary: entry.body,
      services: entry.services,
      entryType: 'maintenance' as const,
      sortAt: getMaintenanceSortAt(entry),
    })),
  ].sort((left, right) => Date.parse(right.sortAt) - Date.parse(left.sortAt))
}

export function IncidentTimeline({
  incidents,
  maintenance = [],
  selectedService,
  selectedStatus = 'all',
  selectedImpact = 'all',
  title = 'Recent incidents',
  eyebrow = 'Incident log',
  maxEntries,
  services = [],
  loadState = 'ready',
  onRetry,
}: IncidentTimelineProps) {
  const hasIncidentOnlyFilter = selectedStatus !== 'all' || selectedImpact !== 'all'
  const visibleIncidents = filterIncidents(incidents, {
    service: selectedService,
    status: selectedStatus,
    impact: selectedImpact,
  })
  const visibleMaintenance = hasIncidentOnlyFilter
    ? []
    : filterEntriesByService(maintenance, selectedService)
  const entries = mergeTimelineEntries(visibleIncidents, visibleMaintenance)
  const visibleEntries = typeof maxEntries === 'number' ? entries.slice(0, maxEntries) : entries
  const serviceNames = new Map(services.map((service) => [service.id, service.name]))

  return (
    <section className="panel">
      <div className="section-heading">
        <div>
          <p className="eyebrow">{eyebrow}</p>
          <h2>{title}</h2>
        </div>
        <p>Operator notes, maintenance windows, and recovery milestones share one timeline language.</p>
      </div>

      <div className="timeline">
        {visibleEntries.map((entry) => (
          <article className="timeline-entry" key={entry.id}>
            <div className={`timeline-entry__marker timeline-entry__marker--${entry.impact}`} />
            <div className="timeline-entry__content">
              <div className="timeline-entry__header">
                <h3>{entry.title}</h3>
                <span className={`timeline-tag timeline-tag--${entry.status}`}>{entry.status}</span>
              </div>
              <p className="timeline-entry__time">
                {entry.entryType === 'maintenance' ? 'Window starts ' : 'Started '}
                {formatTimestamp(entry.startedAt)}
              </p>
              <p>{entry.summary}</p>
              {entry.resolvedAt ? (
                <p className="timeline-entry__footnote">
                  {entry.entryType === 'maintenance' ? 'Ended ' : 'Resolved '}
                  {formatTimestamp(entry.resolvedAt)}
                  {Date.parse(entry.resolvedAt) >= Date.parse(entry.startedAt)
                    ? ` (${formatDuration(Date.parse(entry.resolvedAt) - Date.parse(entry.startedAt))})`
                    : ''}
                </p>
              ) : null}
              <p className="timeline-entry__services">
                <strong>Affected services:</strong>{' '}
                {entry.services.length === 0
                  ? 'All services'
                  : entry.services.map((serviceId) => serviceNames.get(serviceId) ?? serviceId).join(', ')}
              </p>
            </div>
          </article>
        ))}
      </div>
      {visibleEntries.length === 0 ? (
        <div className="timeline-empty" role={loadState === 'loading' || loadState === 'idle' ? 'status' : undefined}>
          <p>
            {loadState === 'loading' || loadState === 'idle'
              ? 'Loading incidents and maintenance…'
              : loadState === 'error'
                ? 'Incident and maintenance history could not be loaded.'
                : 'No incidents or maintenance match this filter.'}
          </p>
          {loadState === 'error' && onRetry ? (
            <button className="status-retry" onClick={onRetry} type="button">Retry</button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
