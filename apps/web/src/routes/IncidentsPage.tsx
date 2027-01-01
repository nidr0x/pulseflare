import { useEffect, useState } from 'react'

import {
  IncidentTimeline,
  type IncidentImpactFilter,
  type IncidentStatusFilter,
} from '../components/IncidentTimeline'
import { EMPTY_INCIDENT_PAGE_DATA, type IncidentPageData, type SnapshotLoadState, type StatusSnapshot } from '../lib/api'

type IncidentsPageProps = {
  data?: IncidentPageData
  snapshot?: StatusSnapshot
  loadState?: SnapshotLoadState
  onRetry?: () => void
}

const VALID_STATUS_FILTERS = new Set<IncidentStatusFilter>(['all', 'open', 'resolved'])
const VALID_IMPACT_FILTERS = new Set<IncidentImpactFilter>(['all', 'minor', 'major'])

function readInitialFilters(): {
  service: string
  status: IncidentStatusFilter
  impact: IncidentImpactFilter
} {
  if (typeof window === 'undefined') {
    return { service: 'all', status: 'all', impact: 'all' }
  }

  const params = new URLSearchParams(window.location.search)
  const rawStatus = params.get('status') as IncidentStatusFilter | null
  const rawImpact = params.get('impact') as IncidentImpactFilter | null

  return {
    service: params.get('service') || 'all',
    status: rawStatus && VALID_STATUS_FILTERS.has(rawStatus) ? rawStatus : 'all',
    impact: rawImpact && VALID_IMPACT_FILTERS.has(rawImpact) ? rawImpact : 'all',
  }
}

export function IncidentsPage({ data: suppliedData, snapshot, loadState = 'ready', onRetry = () => undefined }: IncidentsPageProps) {
  const initialFilters = readInitialFilters()
  const [selectedService, setSelectedService] = useState<string>(initialFilters.service)
  const [selectedStatus, setSelectedStatus] = useState<IncidentStatusFilter>(initialFilters.status)
  const [selectedImpact, setSelectedImpact] = useState<IncidentImpactFilter>(initialFilters.impact)
  const data = suppliedData ?? (snapshot
    ? {
        product: snapshot.product,
        services: snapshot.services.map(({ id, name }) => ({ id, name })),
        incidents: snapshot.incidents,
        maintenance: snapshot.maintenance,
      }
    : EMPTY_INCIDENT_PAGE_DATA)

  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }

    const params = new URLSearchParams()
    if (selectedService !== 'all') params.set('service', selectedService)
    if (selectedStatus !== 'all') params.set('status', selectedStatus)
    if (selectedImpact !== 'all') params.set('impact', selectedImpact)

    const query = params.toString()
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}`
    window.history.replaceState({}, '', nextUrl)
  }, [selectedService, selectedStatus, selectedImpact])

  return (
    <div className="page-stack">
      <section className="panel panel-header">
        <div className="section-heading">
          <div>
            <p className="eyebrow">History</p>
            <h1>Incidents & Maintenance</h1>
          </div>
          <p>Filter the public log by service, status, or impact while keeping incidents and scheduled work in one place.</p>
        </div>

        <div className="filter-row" role="group" aria-label="Filter incidents by service">
          <button
            aria-pressed={selectedService === 'all'}
            className={selectedService === 'all' ? 'filter-chip filter-chip--active' : 'filter-chip'}
            onClick={() => setSelectedService('all')}
            type="button"
          >
            All services
          </button>

          {data.services.map((service) => (
            <button
              aria-pressed={selectedService === service.id}
              className={selectedService === service.id ? 'filter-chip filter-chip--active' : 'filter-chip'}
              key={service.id}
              onClick={() => setSelectedService(service.id)}
              type="button"
            >
              {service.name}
            </button>
          ))}
        </div>

        <div className="filter-row" role="group" aria-label="Filter incidents by status">
          {([
            ['all', 'All statuses'],
            ['open', 'Open'],
            ['resolved', 'Resolved'],
          ] as const).map(([value, label]) => (
            <button
              aria-pressed={selectedStatus === value}
              className={selectedStatus === value ? 'filter-chip filter-chip--active' : 'filter-chip'}
              key={value}
              onClick={() => setSelectedStatus(value)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>

        <div className="filter-row" role="group" aria-label="Filter incidents by impact">
          {([
            ['all', 'All impacts'],
            ['major', 'Major'],
            ['minor', 'Minor'],
          ] as const).map(([value, label]) => (
            <button
              aria-pressed={selectedImpact === value}
              className={selectedImpact === value ? 'filter-chip filter-chip--active' : 'filter-chip'}
              key={value}
              onClick={() => setSelectedImpact(value)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      <IncidentTimeline
        incidents={data.incidents}
        maintenance={data.maintenance}
        services={data.services}
        selectedService={selectedService}
        selectedStatus={selectedStatus}
        selectedImpact={selectedImpact}
        loadState={loadState}
        onRetry={onRetry}
        title="Full incident history"
        eyebrow="Activity"
      />
    </div>
  )
}
