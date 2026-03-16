import { startTransition, useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import routesUrl from './assets/data/routes.txt?url'
import shapesUrl from './assets/data/shapes.txt?url'
import tripsUrl from './assets/data/trips.txt?url'
import './App.css'

const FEED_URL =
  'https://mna.mecatran.com/utw/ws/gtfsfeed/vehicles/valleymetro?apiKey=4f22263f69671d7f49726c3011333e527368211f&asJson=true'
const PHOENIX_CENTER = [33.4484, -112.074]
const REFRESH_INTERVAL_MS = 1000
const STREET_BASEMAP_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
const STREET_BASEMAP_ATTRIBUTION = '&copy; OpenStreetMap contributors'
const SATELLITE_BASEMAP_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const SATELLITE_BASEMAP_ATTRIBUTION =
  'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'
const BASEMAP_STORAGE_KEY = 'transitTime.basemapMode'

function getInitialBasemapMode() {
  if (typeof window === 'undefined') {
    return 'satellite'
  }

  const storedMode = window.localStorage.getItem(BASEMAP_STORAGE_KEY)

  return storedMode === 'map' || storedMode === 'satellite' ? storedMode : 'satellite'
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatTimestamp(timestamp) {
  if (!timestamp) {
    return 'Unknown'
  }

  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit'
  }).format(timestamp)
}

function formatSpeed(speedMps) {
  if (!Number.isFinite(speedMps)) {
    return 'Unknown'
  }

  return `${speedMps.toFixed(2)} m/s`
}

function formatSpeedMph(speedMps) {
  if (!Number.isFinite(speedMps)) {
    return 'Unknown'
  }

  return `${(speedMps * 2.23694).toFixed(1)} mph`
}

function formatStatus(status) {
  if (!status) {
    return 'Unknown'
  }

  return status
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

function normalizeRouteColor(value, fallback) {
  const match = String(value ?? '')
    .trim()
    .match(/^#?([0-9a-fA-F]{6})$/)

  if (!match) {
    return fallback
  }

  return `#${match[1].toUpperCase()}`
}

function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    const nextCharacter = text[index + 1]

    if (inQuotes) {
      if (character === '"' && nextCharacter === '"') {
        field += '"'
        index += 1
      } else if (character === '"') {
        inQuotes = false
      } else {
        field += character
      }

      continue
    }

    if (character === '"') {
      inQuotes = true
      continue
    }

    if (character === ',') {
      row.push(field.trim())
      field = ''
      continue
    }

    if (character === '\n') {
      row.push(field.trim())
      rows.push(row)
      row = []
      field = ''
      continue
    }

    if (character !== '\r') {
      field += character
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim())
    rows.push(row)
  }

  const [headers = [], ...dataRows] = rows

  return dataRows
    .filter((dataRow) => dataRow.some((value) => value !== ''))
    .map((dataRow) =>
      Object.fromEntries(headers.map((header, index) => [header, dataRow[index] ?? '']))
    )
}

function buildRouteStyles(routesText) {
  return new Map(
    parseCsv(routesText).map((route) => [
      route.route_id,
      {
        shortName: route.route_short_name || route.route_id,
        longName: route.route_long_name || '',
        color: normalizeRouteColor(route.route_color, '#7A7F87'),
        textColor: normalizeRouteColor(route.route_text_color, '#FFFFFF')
      }
    ])
  )
}

function buildShapeIndexes(tripsText, shapesText) {
  const tripToShapeId = new Map()

  parseCsv(tripsText).forEach((trip) => {
    if (trip.trip_id && trip.shape_id && !tripToShapeId.has(trip.trip_id)) {
      tripToShapeId.set(trip.trip_id, trip.shape_id)
    }
  })

  const rowsByShape = new Map()

  parseCsv(shapesText).forEach((shapePoint) => {
    if (!shapePoint.shape_id) {
      return
    }

    const latitude = Number(shapePoint.shape_pt_lat)
    const longitude = Number(shapePoint.shape_pt_lon)
    const sequence = Number(shapePoint.shape_pt_sequence)

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      !Number.isFinite(sequence)
    ) {
      return
    }

    const currentRows = rowsByShape.get(shapePoint.shape_id) ?? []

    currentRows.push({
      latitude,
      longitude,
      sequence
    })

    rowsByShape.set(shapePoint.shape_id, currentRows)
  })

  const shapeIdToLatLngs = new Map()

  rowsByShape.forEach((points, shapeId) => {
    points.sort((left, right) => left.sequence - right.sequence)
    shapeIdToLatLngs.set(
      shapeId,
      points.map((point) => [point.latitude, point.longitude])
    )
  })

  return { tripToShapeId, shapeIdToLatLngs }
}

function normalizeFeed(feed) {
  const entities = Array.isArray(feed?.entity) ? feed.entity : []

  return entities.flatMap((entity) => {
    const vehicleEntity = entity?.vehicle
    const position = vehicleEntity?.position
    const trip = vehicleEntity?.trip ?? {}
    const vehicleInfo = vehicleEntity?.vehicle ?? {}

    if (!position) {
      return []
    }

    const latitude = Number(position.latitude)
    const longitude = Number(position.longitude)

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      (latitude === 0 && longitude === 0)
    ) {
      return []
    }

    return [
      {
        id: String(entity?.id ?? `${latitude}-${longitude}`),
        vehicleId: String(vehicleInfo?.id ?? entity?.id ?? 'Unknown'),
        routeId: trip?.routeId ? String(trip.routeId) : 'Unknown',
        tripId: trip?.tripId ? String(trip.tripId) : null,
        latitude,
        longitude,
        bearing: Number.isFinite(Number(position.bearing))
          ? Number(position.bearing)
          : 0,
        speedMps: Number.isFinite(Number(position.speed))
          ? Number(position.speed)
          : NaN,
        timestamp: vehicleEntity?.timestamp
          ? new Date(Number(vehicleEntity.timestamp) * 1000)
          : null,
        status: vehicleEntity?.currentStatus ?? null,
        stopId: vehicleEntity?.stopId ? String(vehicleEntity.stopId) : 'Unknown'
      }
    ]
  })
}

function createVehicleIcon(vehicle, routeStyles) {
  const routeStyle = routeStyles.get(vehicle.routeId)

  return L.divIcon({
    className: 'vehicle-marker-shell',
    html: `
      <span class="vehicle-marker" style="--bearing: ${vehicle.bearing}deg; --route-color: ${routeStyle?.color ?? '#7A7F87'};">
        <span class="vehicle-marker__dot"></span>
        <span class="vehicle-marker__arrow" aria-hidden="true"></span>
      </span>
    `,
    iconSize: [12, 12],
    iconAnchor: [6, 6]
  })
}

function createVehiclePopup(vehicle, routeStyles, hasShape) {
  const routeStyle = routeStyles.get(vehicle.routeId)
  const routeLabel = routeStyle
    ? `${routeStyle.shortName}${routeStyle.longName ? ` ${routeStyle.longName}` : ''}`
    : vehicle.routeId

  return `
    <div class="vehicle-popup">
      <div class="vehicle-popup__route" style="--route-color: ${routeStyle?.color ?? '#7A7F87'}; --route-text-color: ${routeStyle?.textColor ?? '#FFFFFF'};">
        ${escapeHtml(routeLabel)}
      </div>
      <div class="vehicle-popup__row"><span>Route</span><strong>${escapeHtml(vehicle.routeId)}</strong></div>
      <div class="vehicle-popup__row"><span>Vehicle</span><strong>${escapeHtml(vehicle.vehicleId)}</strong></div>
      <div class="vehicle-popup__row"><span>Status</span><strong>${escapeHtml(formatStatus(vehicle.status))}</strong></div>
      <div class="vehicle-popup__row"><span>Speed</span><strong>${escapeHtml(formatSpeed(vehicle.speedMps))}</strong></div>
      <div class="vehicle-popup__row"><span>Bearing</span><strong>${escapeHtml(vehicle.bearing.toFixed(1))}°</strong></div>
      <div class="vehicle-popup__row"><span>Stop</span><strong>${escapeHtml(vehicle.stopId)}</strong></div>
      <div class="vehicle-popup__row"><span>Trip</span><strong>${escapeHtml(vehicle.tripId ?? 'Unknown')}</strong></div>
      <div class="vehicle-popup__row"><span>Shape</span><strong>${escapeHtml(hasShape ? 'Available' : 'Unavailable')}</strong></div>
      <div class="vehicle-popup__row"><span>Lat</span><strong>${escapeHtml(vehicle.latitude.toFixed(6))}</strong></div>
      <div class="vehicle-popup__row"><span>Lng</span><strong>${escapeHtml(vehicle.longitude.toFixed(6))}</strong></div>
      <div class="vehicle-popup__row"><span>Updated</span><strong>${escapeHtml(formatTimestamp(vehicle.timestamp))}</strong></div>
    </div>
  `
}

function matchesSearchTerm(vehicle, routeStyles, searchTerm) {
  if (!searchTerm) {
    return true
  }

  const routeStyle = routeStyles.get(vehicle.routeId)
  const haystack = [vehicle.routeId, routeStyle?.shortName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

  return haystack.includes(searchTerm)
}

function compareRouteLabels(left, right) {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
}

function App() {
  const mapElementRef = useRef(null)
  const mapRef = useRef(null)
  const vehicleMarkersRef = useRef(new Map())
  const allRoutesLayerRef = useRef(null)
  const selectedShapeRef = useRef(null)
  const userLocationMarkerRef = useRef(null)
  const userLocationAccuracyRef = useRef(null)
  const basemapLayerRef = useRef(null)
  const hasRequestedUserLocationRef = useRef(false)
  const hasFitBoundsRef = useRef(false)
  const searchInputRef = useRef(null)
  const legendRef = useRef(null)
  const [vehicles, setVehicles] = useState([])
  const [routeStyles, setRouteStyles] = useState(() => new Map())
  const [shapeIndexes, setShapeIndexes] = useState(() => ({
    tripToShapeId: new Map(),
    shapeIdToLatLngs: new Map()
  }))
  const [selectedVehicleId, setSelectedVehicleId] = useState(null)
  const [isSearchExpanded, setIsSearchExpanded] = useState(false)
  const [isLegendOpen, setIsLegendOpen] = useState(false)
  const [isMobileStatsOpen, setIsMobileStatsOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [currentTime, setCurrentTime] = useState(() => new Date())
  const [basemapMode, setBasemapMode] = useState(getInitialBasemapMode)
  const normalizedSearchTerm = searchTerm.trim().toLowerCase()
  const routeSuggestions = normalizedSearchTerm
    ? [...routeStyles.entries()]
        .map(([routeId, routeStyle]) => ({
          routeId,
          shortName: routeStyle.shortName || routeId,
          longName: routeStyle.longName || ''
        }))
        .filter((route) =>
          `${route.shortName}`.toLowerCase().startsWith(normalizedSearchTerm)
        )
        .sort((left, right) => compareRouteLabels(left.shortName, right.shortName))
    : []
  const searchFilteredVehicles = vehicles.filter((vehicle) =>
    matchesSearchTerm(vehicle, routeStyles, normalizedSearchTerm)
  )
  const selectedVehicle = selectedVehicleId
    ? vehicles.find((vehicle) => vehicle.id === selectedVehicleId) ?? null
    : null
  const focusedRouteId = selectedVehicle?.routeId ?? null
  const visibleVehicles = searchFilteredVehicles.filter(
    (vehicle) => !focusedRouteId || vehicle.routeId === focusedRouteId
  )
  const visibleRoutesCount = new Set(
    visibleVehicles.map((vehicle) => vehicle.routeId).filter(Boolean)
  ).size
  const movingVehiclesCount = visibleVehicles.filter(
    (vehicle) => Number.isFinite(vehicle.speedMps) && vehicle.speedMps > 0.5
  ).length
  const averageSpeedMps = visibleVehicles.length
    ? visibleVehicles.reduce(
        (sum, vehicle) => sum + (Number.isFinite(vehicle.speedMps) ? vehicle.speedMps : 0),
        0
      ) / visibleVehicles.length
    : NaN
  const latestVisibleTimestamp = visibleVehicles.reduce((latest, vehicle) => {
    if (!vehicle.timestamp) {
      return latest
    }

    if (!latest || vehicle.timestamp > latest) {
      return vehicle.timestamp
    }

    return latest
  }, null)

  useEffect(() => {
    if (!mapElementRef.current || mapRef.current) {
      return undefined
    }

    const map = L.map(mapElementRef.current, {
      zoomControl: false,
      preferCanvas: true
    })

    map.setView(PHOENIX_CENTER, 10)

    const shapePane = map.createPane('shapePane')
    shapePane.style.zIndex = '500'

    const routeOverlayPane = map.createPane('routeOverlayPane')
    routeOverlayPane.style.zIndex = '450'

    const vehiclePane = map.createPane('vehiclePane')
    vehiclePane.style.zIndex = '625'

    const userLocationPane = map.createPane('userLocationPane')
    userLocationPane.style.zIndex = '675'

    basemapLayerRef.current = L.tileLayer(
      basemapMode === 'map' ? STREET_BASEMAP_URL : SATELLITE_BASEMAP_URL,
      {
        attribution:
          basemapMode === 'map'
            ? STREET_BASEMAP_ATTRIBUTION
            : SATELLITE_BASEMAP_ATTRIBUTION,
        maxZoom: 19
      }
    ).addTo(map)

    mapRef.current = map

    return () => {
      vehicleMarkersRef.current.forEach((marker) => marker.remove())
      vehicleMarkersRef.current.clear()

      if (allRoutesLayerRef.current) {
        allRoutesLayerRef.current.remove()
        allRoutesLayerRef.current = null
      }

      if (selectedShapeRef.current) {
        selectedShapeRef.current.remove()
        selectedShapeRef.current = null
      }

      if (userLocationMarkerRef.current) {
        userLocationMarkerRef.current.remove()
        userLocationMarkerRef.current = null
      }

      if (userLocationAccuracyRef.current) {
        userLocationAccuracyRef.current.remove()
        userLocationAccuracyRef.current = null
      }

      if (basemapLayerRef.current) {
        basemapLayerRef.current.remove()
        basemapLayerRef.current = null
      }

      map.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    window.localStorage.setItem(BASEMAP_STORAGE_KEY, basemapMode)
  }, [basemapMode])

  useEffect(() => {
    const map = mapRef.current

    if (!map) {
      return
    }

    if (basemapLayerRef.current) {
      basemapLayerRef.current.remove()
    }

    basemapLayerRef.current = L.tileLayer(
      basemapMode === 'map' ? STREET_BASEMAP_URL : SATELLITE_BASEMAP_URL,
      {
        attribution:
          basemapMode === 'map'
            ? STREET_BASEMAP_ATTRIBUTION
            : SATELLITE_BASEMAP_ATTRIBUTION,
        maxZoom: 19
      }
    ).addTo(map)
  }, [basemapMode])

  useEffect(() => {
    const requestUserLocation = () => {
      const map = mapRef.current

      if (!map || !navigator.geolocation) {
        return
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const latitude = position.coords.latitude
          const longitude = position.coords.longitude
          const accuracy = position.coords.accuracy

          if (userLocationMarkerRef.current) {
            userLocationMarkerRef.current.remove()
          }

          if (userLocationAccuracyRef.current) {
            userLocationAccuracyRef.current.remove()
          }

          userLocationAccuracyRef.current = L.circle([latitude, longitude], {
            pane: 'userLocationPane',
            radius: accuracy,
            color: '#2563EB',
            weight: 1,
            opacity: 0.22,
            fillColor: '#60A5FA',
            fillOpacity: 0.12,
            interactive: false
          }).addTo(map)

          userLocationMarkerRef.current = L.circleMarker([latitude, longitude], {
            pane: 'userLocationPane',
            radius: 7,
            color: '#EFF6FF',
            weight: 2,
            fillColor: '#2563EB',
            fillOpacity: 1
          })
            .bindPopup('Your location', {
              closeButton: false,
              offset: [0, -8]
            })
            .addTo(map)

          map.flyTo([latitude, longitude], Math.max(map.getZoom(), 14), {
            duration: 0.8
          })
        },
        () => {},
        {
          enableHighAccuracy: true,
          maximumAge: 60000,
          timeout: 10000
        }
      )
    }

    const handleKeyDown = (event) => {
      if (event.defaultPrevented) {
        return
      }

      const target = event.target

      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return
      }

      if (event.key.toLowerCase() === 'l') {
        requestUserLocation()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('transittime:locate-user', requestUserLocation)
    window.plotTransitTimeUserLocation = requestUserLocation

    if (!hasRequestedUserLocationRef.current) {
      hasRequestedUserLocationRef.current = true
      requestUserLocation()
    }

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('transittime:locate-user', requestUserLocation)
      delete window.plotTransitTimeUserLocation
    }
  }, [])

  useEffect(() => {
    if (isSearchExpanded) {
      searchInputRef.current?.focus()
    }
  }, [isSearchExpanded])

  useEffect(() => {
    const handlePointerDown = (event) => {
      if (!legendRef.current?.contains(event.target)) {
        setIsLegendOpen(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [])

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setCurrentTime(new Date())
    }, 1000)

    return () => {
      window.clearInterval(intervalId)
    }
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()

    const loadRouteStyles = async () => {
      try {
        const routesText = await fetch(routesUrl, {
          signal: controller.signal
        }).then((response) => response.text())

        if (!active) {
          return
        }

        startTransition(() => {
          setRouteStyles(buildRouteStyles(routesText))
        })
      } catch {
        if (!active || controller.signal.aborted) {
          return
        }
      }
    }

    void loadRouteStyles()

    return () => {
      active = false 
      controller.abort()
    }
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()

    const loadShapes = async () => {
      try {
        const [tripsText, shapesText] = await Promise.all([
          fetch(tripsUrl, { signal: controller.signal }).then((response) =>
            response.text()
          ),
          fetch(shapesUrl, { signal: controller.signal }).then((response) =>
            response.text()
          )
        ])

        if (!active) {
          return
        }

        startTransition(() => {
          setShapeIndexes(buildShapeIndexes(tripsText, shapesText))
        })
      } catch {
        if (!active || controller.signal.aborted) {
          return
        }
      }
    }

    void loadShapes()

    return () => {
      active = false
      controller.abort()
    }
  }, [])

  useEffect(() => {
    let active = true
    let activeController = null

    const loadVehicles = async () => {
      const controller = new AbortController()
      activeController = controller

      try {
        const response = await fetch(FEED_URL, { signal: controller.signal })

        if (!response.ok) {
          throw new Error(`Feed request failed with ${response.status}`)
        }

        const feed = await response.json()
        const nextVehicles = normalizeFeed(feed)

        if (!active) {
          return
        }

        startTransition(() => {
          setVehicles(nextVehicles)
        })
      } catch {
        if (!active || controller.signal.aborted) {
          return
        }
      }
    }

    void loadVehicles()
    const intervalId = window.setInterval(() => {
      void loadVehicles()
    }, REFRESH_INTERVAL_MS)

    return () => {
      active = false
      window.clearInterval(intervalId)
      activeController?.abort()
    }
  }, [])

  useEffect(() => {
    if (!selectedVehicleId) {
      return
    }

    const stillExists = visibleVehicles.some(
      (vehicle) => vehicle.id === selectedVehicleId
    )

    if (!stillExists) {
      setSelectedVehicleId(null)
    }
  }, [selectedVehicleId, visibleVehicles])

  useEffect(() => {
    const map = mapRef.current

    if (!map) {
      return
    }

    const nextKeys = new Set()

    visibleVehicles.forEach((vehicle) => {
      nextKeys.add(vehicle.id)

      let marker = vehicleMarkersRef.current.get(vehicle.id)
      const shapeId = vehicle.tripId
        ? shapeIndexes.tripToShapeId.get(vehicle.tripId)
        : null
      const hasShape = Boolean(shapeId && shapeIndexes.shapeIdToLatLngs.has(shapeId))

      if (!marker) {
        marker = L.marker([vehicle.latitude, vehicle.longitude], {
          icon: createVehicleIcon(vehicle, routeStyles),
          pane: 'vehiclePane'
        })

        marker.on('click', () => {
          setSelectedVehicleId(vehicle.id)
        })

        marker.on('popupclose', () => {
          setSelectedVehicleId((current) =>
            current === vehicle.id ? null : current
          )
        })

        marker.bindPopup(
          createVehiclePopup(vehicle, routeStyles, hasShape),
          {
            closeButton: false,
            offset: [0, -8]
          }
        )
        marker.addTo(map)
        vehicleMarkersRef.current.set(vehicle.id, marker)
      }

      marker.setLatLng([vehicle.latitude, vehicle.longitude])
      marker.setIcon(createVehicleIcon(vehicle, routeStyles))
      marker.setPopupContent(createVehiclePopup(vehicle, routeStyles, hasShape))

      if (selectedVehicleId === vehicle.id && marker.isPopupOpen()) {
        marker.openPopup()
      }
    })

    vehicleMarkersRef.current.forEach((marker, key) => {
      if (!nextKeys.has(key)) {
        marker.remove()
        vehicleMarkersRef.current.delete(key)
      }
    })

    if (!hasFitBoundsRef.current && visibleVehicles.length) {
      const bounds = L.latLngBounds(
        visibleVehicles.map((vehicle) => [vehicle.latitude, vehicle.longitude])
      )

      if (bounds.isValid()) {
        map.fitBounds(bounds.pad(0.06))
        hasFitBoundsRef.current = true
      }
    }
  }, [routeStyles, selectedVehicleId, shapeIndexes, visibleVehicles])

  useEffect(() => {
    const map = mapRef.current

    if (!map) {
      return
    }

    if (allRoutesLayerRef.current) {
      allRoutesLayerRef.current.remove()
      allRoutesLayerRef.current = null
    }

    const shapeIds = new Set()
    const polylines = []

    visibleVehicles.forEach((vehicle) => {
      if (!vehicle.tripId) {
        return
      }

      const shapeId = shapeIndexes.tripToShapeId.get(vehicle.tripId)

      if (!shapeId || shapeIds.has(shapeId)) {
        return
      }

      const latLngs = shapeIndexes.shapeIdToLatLngs.get(shapeId)

      if (!latLngs?.length) {
        return
      }

      shapeIds.add(shapeId)

      const routeStyle = routeStyles.get(vehicle.routeId)
      const isFocusedRoute = vehicle.routeId === focusedRouteId

      polylines.push(
        L.polyline(latLngs, {
          pane: 'routeOverlayPane',
          color: routeStyle?.color ?? '#7A7F87',
          weight: isFocusedRoute ? 3.5 : 2.5,
          opacity: isFocusedRoute ? 0.58 : 0.34,
          lineCap: 'round',
          lineJoin: 'round'
        })
      )
    })

    if (!polylines.length) {
      return
    }

    allRoutesLayerRef.current = L.layerGroup(polylines).addTo(map)
  }, [focusedRouteId, routeStyles, shapeIndexes, visibleVehicles])

  useEffect(() => {
    const map = mapRef.current

    if (!map) {
      return
    }

    if (selectedShapeRef.current) {
      selectedShapeRef.current.remove()
      selectedShapeRef.current = null
    }

    if (!selectedVehicleId) {
      return
    }

    const vehicle =
      visibleVehicles.find((item) => item.id === selectedVehicleId) ?? selectedVehicle

    if (!vehicle?.tripId) {
      return
    }

    const shapeId = shapeIndexes.tripToShapeId.get(vehicle.tripId)
    const latLngs = shapeId ? shapeIndexes.shapeIdToLatLngs.get(shapeId) : null

    if (!latLngs?.length) {
      return
    }

    const routeStyle = routeStyles.get(vehicle.routeId)
    const polyline = L.polyline(latLngs, {
      pane: 'shapePane',
      color: routeStyle?.color ?? '#7A7F87',
      weight: 4,
      opacity: 0.72,
      lineCap: 'round',
      lineJoin: 'round'
    })

    polyline.addTo(map)
    selectedShapeRef.current = polyline
  }, [routeStyles, selectedVehicle, selectedVehicleId, shapeIndexes, visibleVehicles])

  useEffect(() => {
    const map = mapRef.current

    if (!map) {
      return undefined
    }
  }, [])

  return (
    <main className="map-shell">
      <div className="top-chrome">
        <div className="brand-tag">
          <img className="brand-tag__logo" src="/logo.svg" alt="" aria-hidden="true" />
          <span>phxTransit</span>
        </div>
        <div
          className={`search-shell${isSearchExpanded ? ' search-shell--expanded' : ''}`}
        >
          <div className="search-shell__surface">
            <button
              className="search-shell__button"
              type="button"
              aria-label="Search buses"
              onClick={() => {
                if (isSearchExpanded && !searchTerm) {
                  setIsSearchExpanded(false)
                  return
                }

                setIsSearchExpanded(true)
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M10.5 4a6.5 6.5 0 1 0 4.03 11.6l4.44 4.44l1.06-1.06l-4.44-4.44A6.5 6.5 0 0 0 10.5 4Zm0 1.5a5 5 0 1 1 0 10a5 5 0 0 1 0-10Z"
                  fill="currentColor"
                />
              </svg>
            </button>
            <input
              ref={searchInputRef}
              className="search-shell__input"
              type="text"
              value={searchTerm}
              placeholder="Search route number"
              onChange={(event) => setSearchTerm(event.target.value)}
              onBlur={() => {
                if (!searchTerm) {
                  setIsSearchExpanded(false)
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && routeSuggestions.length) {
                  event.preventDefault()
                  setSearchTerm(routeSuggestions[0].shortName)
                }

                if (event.key === 'Escape') {
                  setSearchTerm('')
                  setIsSearchExpanded(false)
                }
              }}
            />
            <button
              className="search-shell__close"
              type="button"
              aria-label="Close route search"
              onClick={() => {
                setSearchTerm('')
                setIsSearchExpanded(false)
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M6.53 5.47L12 10.94l5.47-5.47l1.06 1.06L13.06 12l5.47 5.47l-1.06 1.06L12 13.06l-5.47 5.47l-1.06-1.06L10.94 12L5.47 6.53l1.06-1.06Z"
                  fill="currentColor"
                />
              </svg>
            </button>
          </div>
          {routeSuggestions.length ? (
            <div className="search-shell__suggestions" role="listbox" aria-label="Route suggestions">
              {routeSuggestions.map((route) => (
                <button
                  key={route.routeId}
                  className="search-shell__suggestion"
                  type="button"
                  onMouseDown={(event) => {
                    event.preventDefault()
                  }}
                  onClick={() => {
                    setSearchTerm(route.shortName)
                    searchInputRef.current?.focus()
                  }}
                >
                  <strong>{route.shortName}</strong>
                  <span>{route.longName || route.routeId}</span>
                </button>
              ))}
            </div>
          ) : null} 
        </div>
        <div
          ref={legendRef}
          className={`legend-shell${isLegendOpen ? ' legend-shell--open' : ''}`}
        >
          <button
            className="legend-shell__button"
            type="button"
            aria-label="Open map legend"
            aria-expanded={isLegendOpen}
            onClick={() => setIsLegendOpen((current) => !current)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 3.75a8.25 8.25 0 1 1 0 16.5a8.25 8.25 0 0 1 0-16.5Zm0 1.5a6.75 6.75 0 1 0 0 13.5a6.75 6.75 0 0 0 0-13.5Zm-.06 9.2h.12c.42 0 .75.33.75.75s-.33.75-.75.75h-.12a.75.75 0 0 1 0-1.5Zm.08-6.2c1.49 0 2.53.92 2.53 2.25c0 1.01-.53 1.63-1.48 2.23c-.79.49-.99.76-.99 1.34v.18h-1.5v-.3c0-1.08.45-1.7 1.43-2.32c.78-.48 1.03-.82 1.03-1.34c0-.52-.4-.94-1.08-.94c-.68 0-1.11.37-1.23 1.02l-1.46-.18c.18-1.54 1.34-2.64 2.75-2.64Z"
                fill="currentColor"
              />
            </svg>
          </button>
          <div
            className={`legend-shell__panel${isLegendOpen ? ' legend-shell__panel--open' : ''}`}
            aria-label="Map legend"
            aria-hidden={!isLegendOpen}
          >
            <div className="legend-shell__item">
              <span className="legend-shell__swatch legend-shell__swatch--bus" />
              <div>
                <strong>Purple</strong>
                <span>Metro Bus</span>
              </div>
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__swatch legend-shell__swatch--light-rail" />
              <div>
                <strong>Blue</strong>
                <span>Light Rail A</span>
              </div> 
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__swatch legend-shell__swatch--light-rail-b" />
              <div>
                <strong>Orange</strong>
                <span>Light Rail B</span>
              </div>
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__swatch legend-shell__swatch--location" />
              <div>
                <strong>Your Location</strong>
                <span>Your Location</span>
              </div>
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__swatch legend-shell__swatch--unknown" />
              <div>
                <strong>Gray</strong>
                <span>Unknown</span>
              </div>
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path
                    d="M3 6.5L8.5 4l7 2.5L21 4v13.5L15.5 20l-7-2.5L3 20V6.5Zm6.5-.8v10.8l5 1.8V7.5l-5-1.8Zm-5 1.8v10.3l3-.9V6.1l-3 1.4Zm12 0v10.8l3 1.1V6.1l-3 1.4Z"
                    fill="currentColor"
                  />
                </svg>
              </span>
              <div>
                <strong>Street Map</strong>
                <span>Street Map</span>
              </div>
            </div>
            <div className="legend-shell__item">
              <span className="legend-shell__icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path
                    d="M5 5.5h14A1.5 1.5 0 0 1 20.5 7v10A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17V7A1.5 1.5 0 0 1 5 5.5Zm0 1.5v10h14V7H5Zm2 8.5h10l-3.3-4.2l-2.4 3l-1.7-2.1L7 15.5Zm7-6.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 0 0 0-3Z"
                    fill="currentColor"
                  />
                </svg>
              </span>
              <div>
                <strong>Satellite Map</strong>
                <span>Satellite Map</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="basemap-toggle" aria-label="Basemap toggle">
        <button
          className={`basemap-toggle__button${
            basemapMode === 'map' ? ' basemap-toggle__button--active' : ''
          }`}
          type="button"
          aria-label="Street map"
          onClick={() => setBasemapMode('map')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M3 6.5L8.5 4l7 2.5L21 4v13.5L15.5 20l-7-2.5L3 20V6.5Zm6.5-.8v10.8l5 1.8V7.5l-5-1.8Zm-5 1.8v10.3l3-.9V6.1l-3 1.4Zm12 0v10.8l3 1.1V6.1l-3 1.4Z"
              fill="currentColor"
            />
          </svg>
        </button>
        <button
          className={`basemap-toggle__button${
            basemapMode === 'satellite' ? ' basemap-toggle__button--active' : ''
          }`}
          type="button"
          aria-label="Satellite map"
          onClick={() => setBasemapMode('satellite')}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M5 5.5h14A1.5 1.5 0 0 1 20.5 7v10A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17V7A1.5 1.5 0 0 1 5 5.5Zm0 1.5v10h14V7H5Zm2 8.5h10l-3.3-4.2l-2.4 3l-1.7-2.1L7 15.5Zm7-6.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 0 0 0-3Z"
              fill="currentColor"
            />
          </svg>
        </button>
      </div>
      <div className="status-bar status-bar--desktop" aria-label="Live transit metrics">
        <div className="status-bar__item">
          <span className="status-bar__label">Showing</span>
          <strong className="status-bar__value">
            {visibleVehicles.length}
            {visibleVehicles.length !== vehicles.length ? ` / ${vehicles.length}` : ''}
          </strong>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">Routes</span>
          <strong className="status-bar__value">{visibleRoutesCount}</strong>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">Moving</span>
          <strong className="status-bar__value">{movingVehiclesCount}</strong>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">Avg speed</span>
          <strong className="status-bar__value">{formatSpeedMph(averageSpeedMps)}</strong>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">Updated</span>
          <strong className="status-bar__value">{formatTimestamp(latestVisibleTimestamp)}</strong>
        </div>
        <div className="status-bar__item">
          <span className="status-bar__label">Current time</span>
          <strong className="status-bar__value">{formatTimestamp(currentTime)}</strong>
        </div>
      </div>
      <div
        className={`status-drawer${isMobileStatsOpen ? ' status-drawer--open' : ''}`}
        aria-label="Mobile transit statistics"
      >
        <button
          className={`status-drawer__toggle${
            isMobileStatsOpen ? ' status-drawer__toggle--hidden' : ''
          }`}
          type="button"
          aria-expanded={isMobileStatsOpen}
          aria-controls="mobile-statistics-panel"
          onClick={() => setIsMobileStatsOpen(true)}
        >
          View Statistics
        </button>
        <div
          className="status-drawer__panel"
          id="mobile-statistics-panel"
          aria-hidden={!isMobileStatsOpen}
        >
          <div className="status-drawer__header">
            <span className="status-drawer__title">Statistics</span>
            <button
              className="status-drawer__close"
              type="button"
              aria-label="Close statistics"
              onClick={() => setIsMobileStatsOpen(false)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M6.53 5.47a.75.75 0 0 1 1.06 0L12 9.88l4.41-4.41a.75.75 0 1 1 1.06 1.06L13.06 10.94l4.41 4.41a.75.75 0 0 1-1.06 1.06L12 12l-4.41 4.41a.75.75 0 1 1-1.06-1.06l4.41-4.41-4.41-4.41a.75.75 0 0 1 0-1.06Z"
                  fill="currentColor"
                />
              </svg>
            </button>
          </div>
          <div className="status-drawer__grid">
            <div className="status-bar__item">
              <span className="status-bar__label">Showing</span>
              <strong className="status-bar__value">
                {visibleVehicles.length}
                {visibleVehicles.length !== vehicles.length ? ` / ${vehicles.length}` : ''}
              </strong>
            </div>
            <div className="status-bar__item">
              <span className="status-bar__label">Routes</span>
              <strong className="status-bar__value">{visibleRoutesCount}</strong>
            </div>
            <div className="status-bar__item">
              <span className="status-bar__label">Moving</span>
              <strong className="status-bar__value">{movingVehiclesCount}</strong>
            </div>
            <div className="status-bar__item">
              <span className="status-bar__label">Avg speed</span>
              <strong className="status-bar__value">{formatSpeedMph(averageSpeedMps)}</strong>
            </div>
            <div className="status-bar__item">
              <span className="status-bar__label">Updated</span>
              <strong className="status-bar__value">
                {formatTimestamp(latestVisibleTimestamp)}
              </strong>
            </div>
            <div className="status-bar__item">
              <span className="status-bar__label">Current time</span>
              <strong className="status-bar__value">{formatTimestamp(currentTime)}</strong>
            </div>
          </div>
        </div>
      </div>
      <div className="map-canvas" ref={mapElementRef} />
    </main>
  )
}

export default App
