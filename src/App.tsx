import { useEffect, useMemo, useRef, useState } from 'react'
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, type User } from 'firebase/auth'
import { doc, getDoc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore'
import { groups, initialGames, tournament, type Game } from './data'
import { auth, db } from './firebase'
import './live.css'
import './portal.css'

const tabs = ['Visão geral', 'Jogos', 'Classificação', 'Mata-mata', 'Cartões', 'Artilharia']

type Row = { team: string, p: number, j: number, v: number, e: number, d: number, gp: number, gc: number, s: number, percent: number }
type ChampionshipId = 'ruins' | 'municipal'
type TournamentGroups = Record<string, string[]>
type GroupsByChampionship = Record<ChampionshipId, TournamentGroups>
type BrandingSettings = { name: string, short: string, primary: string, accent: string, secondary: string }
type RosterRow = { position: string, name: string }
type TeamRosters = Record<string, RosterRow[]>
type RostersByChampionship = Record<ChampionshipId, TeamRosters>
type ClockState = { minutes: number, seconds: number, running: boolean, finished: boolean }
type SharedClockState = { elapsedSeconds: number, startedAt: number | null, running: boolean, finished: boolean }
type MatchPeriod = 1 | 2
type MatchStatus = 'live' | 'halftime' | 'finished'
type ChampionshipCloudData = {
  games: Game[]
  groups: TournamentGroups
  rosters: TeamRosters
  branding: BrandingSettings
  liveMatchId: number | null
  period: MatchPeriod
  matchStatus: MatchStatus
  clock: SharedClockState
  addedClock: SharedClockState
}
const emptyClock: SharedClockState = { elapsedSeconds: 0, startedAt: null, running: false, finished: false }
const teamNames = Object.values(groups).flat()
const positions = ['Goleiro', 'Lateral-direito', 'Zagueiro', 'Lateral-esquerdo', 'Volante', 'Meio-campo', 'Meia-atacante', 'Ponta', 'Centroavante', 'Outro']

function sortedGroupEntries<T>(groupMap: Record<string, T>): Array<[string, T]> {
  return Object.entries(groupMap).sort(([first], [second]) =>
    first.localeCompare(second, 'pt-BR', { numeric: true, sensitivity: 'base' })
  )
}

export function orderGames(games: Game[]): { games: Game[], idMap: Map<number, number> } {
  const ordered = [...games].sort((first, second) => {
    const firstIsGroup = first.phase === 'FASE DE GRUPOS'
    const secondIsGroup = second.phase === 'FASE DE GRUPOS'
    if (firstIsGroup !== secondIsGroup) return firstIsGroup ? -1 : 1
    if (firstIsGroup && secondIsGroup) {
      const firstRound = Number(first.round.match(/^\d+/)?.[0] ?? 0)
      const secondRound = Number(second.round.match(/^\d+/)?.[0] ?? 0)
      return firstRound - secondRound
        || first.group.localeCompare(second.group, 'pt-BR', { numeric: true, sensitivity: 'base' })
        || first.id - second.id
    }
    return first.id - second.id
  })
  const idMap = new Map(ordered.map((game, index) => [game.id, index + 1]))
  const replaceGameReferences = (name: string) => name.replace(/JG (\d+)/g, (_, id: string) =>
    `JG ${idMap.get(Number(id)) ?? id}`
  )
  return {
    games: ordered.map((game, index) => ({
      ...game,
      id: index + 1,
      home: replaceGameReferences(game.home),
      away: replaceGameReferences(game.away)
    })),
    idMap
  }
}

export function displayClock(state: SharedClockState, now: number): ClockState {
  const elapsedSeconds = state.elapsedSeconds
    + (state.running && state.startedAt !== null ? Math.floor((now - state.startedAt) / 1000) : 0)
  return {
    minutes: Math.floor(elapsedSeconds / 60),
    seconds: elapsedSeconds % 60,
    running: state.running,
    finished: state.finished
  }
}

function isSharedClockState(value: unknown): value is SharedClockState {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Record<string, unknown>
  return Number.isInteger(state.elapsedSeconds)
    && (state.startedAt === null || typeof state.startedAt === 'number')
    && typeof state.running === 'boolean'
    && typeof state.finished === 'boolean'
}

function isAdminRecord(uid: string) {
  return getDoc(doc(db, 'admins', uid)).then(snapshot => snapshot.exists() && snapshot.data().role === 'admin')
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  return 'Não foi possível concluir a operação. Tente novamente.'
}

function authErrorMessage(error: unknown) {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : ''
  if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') {
    return 'E-mail ou senha incorretos.'
  }
  if (code === 'auth/too-many-requests') return 'Muitas tentativas. Aguarde e tente novamente.'
  if (code === 'auth/network-request-failed') return 'Falha de conexão. Verifique sua internet.'
  return errorMessage(error)
}

function emptyRoster(): RosterRow[] {
  return [...Array.from({ length: 20 }, () => ({ position: '', name: '' })), { position: 'Técnico', name: '' }]
}

const defaultBranding: Record<ChampionshipId, BrandingSettings> = {
  ruins: { name: tournament.name, short: 'Campeonato dos Ruins', primary: tournament.primary, accent: tournament.accent, secondary: tournament.secondary },
  municipal: { name: 'CAMPEONATO MUNICIPAL', short: 'Campeonato Municipal', primary: '#17623a', accent: '#d6ed78', secondary: '#648d78' }
}
const previousRuinsName = 'CAMPEONATO BACELARENSE DOS RUINS'

function loadGroupsByChampionship(): GroupsByChampionship {
  try {
    const saved = JSON.parse(localStorage.getItem('cbf-groups') || 'null') as Partial<GroupsByChampionship> | null
    return {
      ruins: saved?.ruins ?? Object.fromEntries(Object.entries(groups).map(([group, teams]) => [group, [...teams]])),
      municipal: saved?.municipal ?? {}
    }
  } catch {
    return { ruins: Object.fromEntries(Object.entries(groups).map(([group, teams]) => [group, [...teams]])), municipal: {} }
  }
}

function loadGames(storageKey: string, fallback: Game[]): Game[] {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || 'null')
    return orderGames(Array.isArray(stored) ? stored as Game[] : fallback).games
  } catch {
    return orderGames(fallback).games
  }
}

export function buildGroupStageGames(config: TournamentGroups, currentGames: Game[]): Game[] {
  const previousGames = new Map<string, Game>()
  for (const game of currentGames.filter(item => item.phase === 'FASE DE GRUPOS')) {
    const key = [game.home, game.away].sort((a, b) => a.localeCompare(b)).join('|')
    previousGames.set(key, game)
  }

  const fixtures: Game[] = []
  for (const [group, teamList] of sortedGroupEntries(config)) {
    const rotation: Array<string | null> = [...teamList]
    if (rotation.length % 2) rotation.push(null)
    if (rotation.length < 2) continue

    const roundCount = rotation.length - 1
    for (let round = 0; round < roundCount; round++) {
      for (let match = 0; match < rotation.length / 2; match++) {
        const home = rotation[match]
        const away = rotation[rotation.length - 1 - match]
        if (!home || !away) continue

        const key = [home, away].sort((a, b) => a.localeCompare(b)).join('|')
        const previous = previousGames.get(key)
        fixtures.push(previous
          ? { ...previous, id: fixtures.length + 1, group }
          : {
              id: fixtures.length + 1,
              date: 'A definir',
              time: 'A definir',
              home,
              away,
              group,
              phase: 'FASE DE GRUPOS',
              round: `${round + 1}ª RODADA`,
              homeScore: null,
              awayScore: null
            })
      }

      const first = rotation[0]
      const tail = rotation.slice(1)
      rotation.splice(0, rotation.length, first, tail[tail.length - 1], ...tail.slice(0, -1))
    }
  }

  const orderedFixtures = orderGames(fixtures).games
  const knockoutGames = currentGames.filter(item => item.phase !== 'FASE DE GRUPOS').sort((a, b) => a.id - b.id)
  const qualifies = sortedGroupEntries(config).flatMap(([group, teams]) =>
    [1, 2].filter(place => teams.length >= place).map(place => `${place}º GRUPO ${group.replace(/^GRUPO\s+/i, '')}`)
  )
  const preserveOriginalBracket = Object.keys(config).join(',') === 'A,B,C,D' && qualifies.length === 8

  if (preserveOriginalBracket) {
    const hasOriginalSchedule = knockoutGames.filter(game => game.phase === 'QUARTAS DE FINAIS').length === 4
      && knockoutGames.filter(game => game.phase === 'SEMIFINAIS').length === 2
      && knockoutGames.filter(game => game.phase === 'FINAL').length === 2
    const sourceBracket = hasOriginalSchedule ? knockoutGames : initialGames.filter(game => game.phase !== 'FASE DE GRUPOS')
    const restoredBracket = sourceBracket.map(game => {
      const previous = knockoutGames.find(item => item.phase === game.phase && item.home === game.home && item.away === game.away)
      return previous
        ? { ...game, date: previous.date, time: previous.time, homeScore: previous.homeScore, awayScore: previous.awayScore }
        : game
    })
    const knockoutIds = new Map(restoredBracket.map((game, index) => [game.id, orderedFixtures.length + index + 1]))
    const updatedKnockouts = restoredBracket.map(game => ({
      ...game,
      id: knockoutIds.get(game.id) ?? game.id,
      home: game.home.replace(/JG (\d+)/g, (_, id: string) => `JG ${knockoutIds.get(Number(id)) ?? id}`),
      away: game.away.replace(/JG (\d+)/g, (_, id: string) => `JG ${knockoutIds.get(Number(id)) ?? id}`)
    }))
    return [...orderedFixtures, ...updatedKnockouts]
  }

  const generatedKnockouts: Game[] = []
  const createMatch = (phase: string, home: string, away: string) => {
    const previous = knockoutGames.find(game => game.phase === phase && game.home === home && game.away === away)
    const id = orderedFixtures.length + generatedKnockouts.length + 1
    const game: Game = previous
      ? { ...previous, id }
      : { id, date: 'A definir', time: 'A definir', home, away, group: 'MATA-MATA', phase, round: phase, homeScore: null, awayScore: null }
    generatedKnockouts.push(game)
    return game
  }

  let entrants = qualifies
  if (entrants.length > 2 && (entrants.length & (entrants.length - 1)) !== 0) {
    const nextBracketSize = 2 ** Math.floor(Math.log2(entrants.length))
    const matchCount = entrants.length - nextBracketSize
    const byeCount = entrants.length - matchCount * 2
    const byes = entrants.slice(0, byeCount)
    const playInEntrants = entrants.slice(byeCount)
    const playInWinners: string[] = []
    for (let index = 0; index < matchCount; index++) {
      const match = createMatch('REPESCAGEM', playInEntrants[index], playInEntrants[playInEntrants.length - index - 1])
      playInWinners.push(`VENCEDOR DO JG ${match.id}`)
    }
    entrants = [...byes, ...playInWinners]
  }

  while (entrants.length > 1) {
    const phase = entrants.length >= 32 ? `${entrants.length / 2}-AVOS DE FINAL`
      : entrants.length === 16 ? 'OITAVAS DE FINAIS'
      : entrants.length === 8 ? 'QUARTAS DE FINAIS'
      : entrants.length === 4 ? 'SEMIFINAIS'
      : entrants.length === 2 ? 'FINAL'
      : `${entrants.length} DE FINAL`
    const winners: string[] = []
    for (let index = 0; index < entrants.length / 2; index++) {
      const match = createMatch(phase, entrants[index], entrants[entrants.length - index - 1])
      winners.push(`VENCEDOR DO JG ${match.id}`)
    }
    entrants = winners
  }

  return [...orderedFixtures, ...generatedKnockouts]
}

export function resolveKnockoutTeam(name: string, games: Game[], rowsByGroup: Record<string, Row[]>, depth = 0): string {
  if (depth > 16) return name
  const groupPlacement = name.match(/^(\d+)[ºª]\s*GRUPO\s+(.+)$/i)
  if (groupPlacement) {
    const requestedGroup = groupPlacement[2].trim()
    const groupsInTable = Object.keys(rowsByGroup)
    const prefixedGroup = `GRUPO ${requestedGroup.replace(/^GRUPO\s+/i, '')}`
    const matchingGroup = groupsInTable.find(group => group.toLocaleLowerCase() === requestedGroup.toLocaleLowerCase()
      || group.toLocaleLowerCase() === prefixedGroup.toLocaleLowerCase())
    const group = matchingGroup ?? groupsInTable[/^[A-Z]$/i.test(requestedGroup) ? requestedGroup.toUpperCase().charCodeAt(0) - 65 : -1]
    return group ? rowsByGroup[group]?.[Number(groupPlacement[1]) - 1]?.team ?? name : name
  }

  const knockoutWinner = name.match(/^(VENCEDOR|PERDEDOR) DO JG (\d+)$/i)
  if (!knockoutWinner) return name
  const game = games.find(item => item.id === Number(knockoutWinner[2]))
  if (!game || game.homeScore === null || game.awayScore === null || game.homeScore === game.awayScore) return name
  const homeWon = (game.homeScore ?? 0) > (game.awayScore ?? 0)
  const winner = knockoutWinner[1].toUpperCase() === 'VENCEDOR'
  const resolved = (homeWon === winner) ? game.home : game.away
  return resolveKnockoutTeam(resolved, games, rowsByGroup, depth + 1)
}

function loadBranding(): Record<ChampionshipId, BrandingSettings> {
  try {
    const saved = JSON.parse(localStorage.getItem('cbf-branding') || 'null') as Partial<Record<ChampionshipId, BrandingSettings>> | null
    const migrateColor = (value: string | undefined, previous: string, current: string) => value === previous ? current : value ?? current
    const ruins = saved?.ruins
    const municipal = saved?.municipal
    return {
      ruins: {
        name: ruins?.name === previousRuinsName ? defaultBranding.ruins.name : ruins?.name ?? defaultBranding.ruins.name,
        short: ruins?.short ?? defaultBranding.ruins.short,
        primary: migrateColor(ruins?.primary, '#061d57', defaultBranding.ruins.primary),
        accent: migrateColor(ruins?.accent, '#fff500', defaultBranding.ruins.accent),
        secondary: migrateColor(ruins?.secondary, '#2f7dbd', defaultBranding.ruins.secondary)
      },
      municipal: {
        name: municipal?.name ?? defaultBranding.municipal.name,
        short: municipal?.short ?? defaultBranding.municipal.short,
        primary: migrateColor(municipal?.primary, '#17623a', defaultBranding.municipal.primary),
        accent: migrateColor(municipal?.accent, '#f4c542', defaultBranding.municipal.accent),
        secondary: migrateColor(municipal?.secondary, '#278454', defaultBranding.municipal.secondary)
      }
    }
  } catch {
    return defaultBranding
  }
}

function loadRosters(): TeamRosters {
  try {
    const saved = JSON.parse(localStorage.getItem('cbf-rosters') || 'null') as TeamRosters | null
    if (saved && typeof saved === 'object') return Object.fromEntries(teamNames.map(team => [team, saved[team]?.length === 21 ? saved[team] : emptyRoster()]))
    const legacy = JSON.parse(localStorage.getItem('cbr-players') || 'null') as Record<string, string[]> | null
    return Object.fromEntries(teamNames.map(team => {
      const roster = emptyRoster()
      ;(legacy?.[team] || []).slice(0, 20).forEach((name, index) => { roster[index].name = name })
      return [team, roster]
    }))
  } catch {
    return Object.fromEntries(teamNames.map(team => [team, emptyRoster()]))
  }
}

function loadRostersByChampionship(): RostersByChampionship {
  try {
    const saved = JSON.parse(localStorage.getItem('cbf-rosters-by-championship') || 'null') as Partial<RostersByChampionship> | null
    if (saved && typeof saved === 'object') return { ruins: saved.ruins ?? loadRosters(), municipal: saved.municipal ?? {} }
  } catch {
    return { ruins: loadRosters(), municipal: {} }
  }
  return { ruins: loadRosters(), municipal: {} }
}

export function standings(games: Game[], group: string, teams: string[]): Row[] {
  const rows: Record<string, Row> = {}
  for (const team of teams) rows[team] = { team, p: 0, j: 0, v: 0, e: 0, d: 0, gp: 0, gc: 0, s: 0, percent: 0 }

  games.filter(g => g.group === group && g.phase === 'FASE DE GRUPOS' && g.homeScore !== null && g.awayScore !== null).forEach(g => {
    const h = rows[g.home]
    const a = rows[g.away]
    if (!h || !a) return

    h.j++; a.j++
    h.gp += g.homeScore ?? 0
    h.gc += g.awayScore ?? 0
    a.gp += g.awayScore ?? 0
    a.gc += g.homeScore ?? 0

    if ((g.homeScore ?? 0) > (g.awayScore ?? 0)) {
      h.v++; h.p += 3
      a.d++
    } else if ((g.homeScore ?? 0) < (g.awayScore ?? 0)) {
      a.v++; a.p += 3
      h.d++
    } else {
      h.e++; a.e++
      h.p++; a.p++
    }
  })

  return Object.values(rows)
    .map(r => ({ ...r, s: r.gp - r.gc, percent: r.j ? Math.round((r.p / (r.j * 3)) * 100) : 0 }))
    .sort((a, b) => b.p - a.p || b.v - a.v || b.s - a.s || b.gp - a.gp || a.gc - b.gc)
}

function formatClock({ minutes, seconds }: ClockState) {
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function formatLiveRound(game: Game) {
  const round = game.round.match(/^\d+ª RODADA/i)?.[0] ?? game.round
  return `${round} - ${game.date} • ${game.time}`
}

function App() {
  const [view, setView] = useState<'public' | 'admin'>(() =>
    window.location.pathname.replace(/\/+$/, '') === '/adm' ? 'admin' : 'public'
  )
  const [selectedChampionship, setSelectedChampionship] = useState<ChampionshipId | null>(null)
  const championship = selectedChampionship ?? 'ruins'
  const [tab, setTab] = useState('Visão geral')
  const [groupsByChampionship, setGroupsByChampionship] = useState<GroupsByChampionship>(loadGroupsByChampionship)
  const [gamesByChampionship, setGamesByChampionship] = useState<Record<ChampionshipId, Game[]>>(() => ({
    ruins: loadGames('cbr-games', initialGames),
    municipal: loadGames('cbf-municipal-games', [])
  }))
  const games = gamesByChampionship[championship]

  const [rostersByChampionship, setRostersByChampionship] = useState<RostersByChampionship>(loadRostersByChampionship)
  const [rosterDraftsByChampionship, setRosterDraftsByChampionship] = useState<RostersByChampionship>(loadRostersByChampionship)
  const rosters = rostersByChampionship[championship]
  const rosterDrafts = rosterDraftsByChampionship[championship]
  const [rosterSaved, setRosterSaved] = useState(false)
  const [printTarget, setPrintTarget] = useState<'groups' | 'rosters' | null>(null)
  const [printGeneratedAt, setPrintGeneratedAt] = useState('')
  const [brandings, setBrandings] = useState(loadBranding)
  const [selected, setSelected] = useState<number | null>(null)
  const [scores, setScores] = useState<[string, string]>(['', ''])
  const [saved, setSaved] = useState(false)
  const [successNotice, setSuccessNotice] = useState('')
  const successNoticeTimer = useRef<number | null>(null)
  const [adminUser, setAdminUser] = useState<User | null>(null)
  const [authReady, setAuthReady] = useState(false)
  const [cloudError, setCloudError] = useState('')
  const [search, setSearch] = useState('')
  const [roundFilter, setRoundFilter] = useState('')
  const [selectedTeam, setSelectedTeam] = useState('PANTANAL')
  const [selectedLiveId, setSelectedLiveId] = useState<number | null>(null)
  const [clockState, setClockState] = useState<SharedClockState>(emptyClock)
  const [addedClockState, setAddedClockState] = useState<SharedClockState>(emptyClock)
  const [period, setPeriod] = useState<MatchPeriod>(1)
  const [matchStatus, setMatchStatus] = useState<MatchStatus>('live')
  const [clockNow, setClockNow] = useState(Date.now())
  const clock = displayClock(clockState, clockNow)
  const addedClock = displayClock(addedClockState, clockNow)

  const persistChampionship = async (id: ChampionshipId, changes: Partial<ChampionshipCloudData>) => {
    if (!adminUser) throw new Error('Entre com uma conta administrativa para salvar alterações.')
    await setDoc(doc(db, 'championships', id), { ...changes, updatedAt: serverTimestamp() }, { merge: true })
  }

  const notifySuccess = (message: string) => {
    setSuccessNotice(message)
    if (successNoticeTimer.current !== null) window.clearTimeout(successNoticeTimer.current)
    successNoticeTimer.current = window.setTimeout(() => {
      setSuccessNotice('')
      successNoticeTimer.current = null
    }, 2600)
  }

  useEffect(() => () => {
    if (successNoticeTimer.current !== null) window.clearTimeout(successNoticeTimer.current)
  }, [])

  const loginAdmin = async (email: string, password: string) => {
    const credential = await signInWithEmailAndPassword(auth, email, password)
    if (!await isAdminRecord(credential.user.uid)) {
      await signOut(auth)
      throw new Error('Esta conta não está autorizada como administradora. Solicite a liberação do usuário no Firestore.')
    }
    setAdminUser(credential.user)
    setCloudError('')
  }

  const logoutAdmin = async () => {
    try {
      await signOut(auth)
      setAdminUser(null)
      setSelectedChampionship(null)
      setCloudError('')
    } catch (error) {
      setCloudError(`Não foi possível encerrar a sessão: ${errorMessage(error)}`)
    }
  }

  const changeView = (next: 'public' | 'admin') => {
    setView(next)
    const nextPath = next === 'admin' ? '/adm' : '/'
    if (window.location.pathname !== nextPath) window.history.pushState({}, '', nextPath)
    if (next === 'public') setSelectedChampionship(null)
  }

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async user => {
      try {
        if (!user) {
          setAdminUser(null)
        } else if (await isAdminRecord(user.uid)) {
          setAdminUser(user)
        } else {
          setAdminUser(null)
          await signOut(auth)
        }
      } catch (error) {
        setAdminUser(null)
        setCloudError(`Falha ao verificar a conta administrativa: ${errorMessage(error)}`)
      } finally {
        setAuthReady(true)
      }
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    const onPopState = () => setView(window.location.pathname.replace(/\/+$/, '') === '/adm' ? 'admin' : 'public')
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => onSnapshot(doc(db, 'championships', championship), snapshot => {
    if (!snapshot.exists()) {
      setPeriod(1)
      setMatchStatus('live')
      setClockState(emptyClock)
      setAddedClockState(emptyClock)
      setClockNow(Date.now())
      return
    }
    const data = snapshot.data()
    let gameIdMap: Map<number, number> | null = null
    if (Array.isArray(data.games)) {
      const orderedGames = orderGames(data.games as Game[])
      gameIdMap = orderedGames.idMap
      setGamesByChampionship(previous => ({ ...previous, [championship]: orderedGames.games }))
    }
    if (data.groups && typeof data.groups === 'object' && !Array.isArray(data.groups)) {
      setGroupsByChampionship(previous => ({ ...previous, [championship]: data.groups as TournamentGroups }))
    }
    if (data.rosters && typeof data.rosters === 'object' && !Array.isArray(data.rosters)) {
      setRostersByChampionship(previous => ({ ...previous, [championship]: data.rosters as TeamRosters }))
      setRosterDraftsByChampionship(previous => ({ ...previous, [championship]: data.rosters as TeamRosters }))
    }
    if (data.branding && typeof data.branding === 'object' && !Array.isArray(data.branding)) {
      const branding = data.branding as BrandingSettings
      setBrandings(previous => ({
        ...previous,
        [championship]: championship === 'ruins' && branding.name === previousRuinsName
          ? { ...branding, name: defaultBranding.ruins.name }
          : branding
      }))
    }
    if (data.liveMatchId === null || typeof data.liveMatchId === 'number') {
      setSelectedLiveId(data.liveMatchId === null
        ? null
        : gameIdMap?.get(data.liveMatchId) ?? data.liveMatchId)
    }
    const savedAddedClock = isSharedClockState(data.addedClock) ? data.addedClock : null
    setPeriod(data.period === 2 ? 2 : 1)
    setMatchStatus(data.matchStatus === 'halftime' || data.matchStatus === 'finished'
      ? data.matchStatus
      : savedAddedClock?.finished ? 'finished' : 'live')
    if (isSharedClockState(data.clock)) setClockState(data.clock)
    if (savedAddedClock) setAddedClockState(savedAddedClock)
  }, error => {
    setCloudError(`Falha ao acompanhar os dados em tempo real: ${error.message}`)
  }), [championship])

  useEffect(() => {
    localStorage.setItem('cbr-games', JSON.stringify(gamesByChampionship.ruins))
    localStorage.setItem('cbf-municipal-games', JSON.stringify(gamesByChampionship.municipal))
  }, [gamesByChampionship])
  useEffect(() => { localStorage.setItem('cbf-groups', JSON.stringify(groupsByChampionship)) }, [groupsByChampionship])
  useEffect(() => { localStorage.setItem('cbf-rosters-by-championship', JSON.stringify(rostersByChampionship)) }, [rostersByChampionship])
  useEffect(() => { localStorage.setItem('cbf-branding', JSON.stringify(brandings)) }, [brandings])
  const activeGroups = groupsByChampionship[championship]
  const activeTeamNames = Object.values(activeGroups).flat()
  const activeBrand = brandings[championship]
  const updateBrand = async (changes: Partial<BrandingSettings>) => {
    const next = { ...activeBrand, ...changes }
    try {
      await persistChampionship(championship, { branding: next })
      setBrandings(previous => ({ ...previous, [championship]: next }))
      setCloudError('')
      notifySuccess('Alterações do campeonato salvas com sucesso.')
    } catch (error) {
      setCloudError(`Não foi possível salvar a identidade visual: ${errorMessage(error)}`)
    }
  }

  useEffect(() => {
    if (!printTarget) return
    const timer = window.setTimeout(() => {
      window.print()
      setPrintTarget(null)
    }, 100)
    return () => window.clearTimeout(timer)
  }, [printTarget])

  useEffect(() => {
    if (selectedLiveId === null && games.length > 0) {
      const groupGames = games.filter(g => g.phase === 'FASE DE GRUPOS')
      const latestRound = groupGames.reduce(
        (latest, game) => Math.max(latest, Number(game.round.match(/^\d+/)?.[0] ?? 0)),
        0
      )
      const latestRoundGame = groupGames.find(g => Number(g.round.match(/^\d+/)?.[0] ?? 0) === latestRound)
      if (latestRoundGame) setSelectedLiveId(latestRoundGame.id)
    }
  }, [games, selectedLiveId])

  useEffect(() => {
    const liveScoreGame = games.find(game => game.id === selectedLiveId)
    if (liveScoreGame) setScores([liveScoreGame.homeScore?.toString() ?? '', liveScoreGame.awayScore?.toString() ?? ''])
  }, [games, selectedLiveId])

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const updateClock = async (
    kind: 'normal' | 'added',
    update: ClockState | ((previous: ClockState) => ClockState)
  ) => {
    const current = kind === 'normal' ? clock : addedClock
    const currentState = kind === 'normal' ? clockState : addedClockState
    const next = typeof update === 'function' ? update(current) : update
    const nextState: SharedClockState = {
      elapsedSeconds: next.minutes * 60 + next.seconds,
      startedAt: next.running ? (currentState.running ? currentState.startedAt : Date.now()) : null,
      running: next.running,
      finished: next.finished
    }
    const nextMatchStatus = kind === 'normal' && period === 2 && matchStatus === 'halftime' && next.running
      ? 'live'
      : matchStatus
    try {
      await persistChampionship(championship, {
        ...(kind === 'normal' ? { clock: nextState } : { addedClock: nextState }),
        ...(nextMatchStatus !== matchStatus ? { matchStatus: nextMatchStatus } : {})
      })
      if (kind === 'normal') setClockState(nextState)
      else setAddedClockState(nextState)
      if (nextMatchStatus !== matchStatus) setMatchStatus(nextMatchStatus)
      setClockNow(Date.now())
      setCloudError('')
      notifySuccess('Cronômetro atualizado com sucesso.')
    } catch (error) {
      setCloudError(`Não foi possível atualizar o cronômetro: ${errorMessage(error)}`)
    }
  }

  const setClock = (update: ClockState | ((previous: ClockState) => ClockState)) => updateClock('normal', update)
  const setAddedClock = (update: ClockState | ((previous: ClockState) => ClockState)) => updateClock('added', update)

  const saveGame = async () => {
    if (selected === null) {
      setCloudError('Selecione uma partida antes de salvar o placar.')
      return
    }

    const [homeText, awayText] = scores
    const [home, away] = scores.map(Number)
    if (!homeText.trim() || !awayText.trim() || !Number.isInteger(home) || !Number.isInteger(away) || home < 0 || away < 0) {
      setCloudError('Informe um placar válido, com gols iguais ou maiores que zero.')
      return
    }

    const next = games.map(g => g.id === selected ? { ...g, homeScore: home, awayScore: away } : g)
    try {
      await persistChampionship(championship, { games: next })
      setGamesByChampionship(prev => ({ ...prev, [championship]: next }))
      setCloudError('')
      setSaved(true)
      window.setTimeout(() => setSaved(false), 1800)
      notifySuccess('Resultado salvo com sucesso.')
    } catch (error) {
      setCloudError(`Não foi possível salvar o placar: ${errorMessage(error)}`)
    }
  }

  const updateLiveMatch = async (id: number | null) => {
    setSelectedLiveId(id)
    setPeriod(1)
    setMatchStatus('live')
    setClockState(emptyClock)
    setAddedClockState(emptyClock)
    setClockNow(Date.now())
    try {
      await persistChampionship(championship, {
        liveMatchId: id,
        period: 1,
        matchStatus: 'live',
        clock: emptyClock,
        addedClock: emptyClock
      })
      setCloudError('')
      notifySuccess('Partida em destaque atualizada com sucesso.')
    } catch (error) {
      setCloudError(`Não foi possível atualizar a partida em destaque: ${errorMessage(error)}`)
    }
  }

  const finishPeriod = async () => {
    const isFirstPeriod = period === 1
    const nextStatus: MatchStatus = isFirstPeriod ? 'halftime' : 'finished'
    const finishedGameId = selectedLiveId ?? selected
    let nextGames = games
    if (!isFirstPeriod) {
      if (finishedGameId === null) {
        setCloudError('Selecione uma partida antes de encerrar o jogo.')
        return
      }
      const [homeText, awayText] = scores
      const [homeScore, awayScore] = scores.map(Number)
      if (!homeText.trim() || !awayText.trim() || !Number.isInteger(homeScore) || !Number.isInteger(awayScore) || homeScore < 0 || awayScore < 0) {
        setCloudError('Informe um placar válido antes de encerrar o jogo.')
        return
      }
      nextGames = games.map(game => game.id === finishedGameId
        ? { ...game, homeScore, awayScore }
        : game)
      if (!nextGames.some(game => game.id === finishedGameId)) {
        setCloudError('A partida selecionada não foi encontrada no calendário.')
        return
      }
    }
    const frozenClock: SharedClockState = isFirstPeriod
      ? emptyClock
      : {
          elapsedSeconds: clock.minutes * 60 + clock.seconds,
          startedAt: null,
          running: false,
          finished: true
        }
    const frozenAddedClock: SharedClockState = isFirstPeriod
      ? emptyClock
      : {
          elapsedSeconds: addedClock.minutes * 60 + addedClock.seconds,
          startedAt: null,
          running: false,
          finished: true
        }
    const changes: Partial<ChampionshipCloudData> = isFirstPeriod
      ? { period: 2, matchStatus: nextStatus, clock: emptyClock, addedClock: emptyClock }
      : { games: nextGames, matchStatus: nextStatus, clock: frozenClock, addedClock: frozenAddedClock }
    try {
      await persistChampionship(championship, changes)
      if (isFirstPeriod) {
        setPeriod(2)
      } else {
        setGamesByChampionship(previous => ({ ...previous, [championship]: nextGames }))
      }
      setClockState(frozenClock)
      setAddedClockState(frozenAddedClock)
      setClockNow(Date.now())
      setMatchStatus(nextStatus)
      setCloudError('')
      notifySuccess(isFirstPeriod
        ? 'Intervalo da partida atualizado com sucesso.'
        : 'Partida encerrada e placar atualizado com sucesso.')
    } catch (error) {
      setCloudError(`Não foi possível encerrar o tempo da partida: ${errorMessage(error)}`)
    }
  }

  const preparePrint = (target: 'groups' | 'rosters') => {
    setPrintGeneratedAt(new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'short',
      timeStyle: 'short'
    }).format(new Date()))
    setPrintTarget(target)
  }

  const selectedGame = games.find(g => g.id === selected) ?? undefined
  const liveGame = games.find(g => g.id === selectedLiveId) ?? games.find(g => g.phase === 'FASE DE GRUPOS') ?? null

  useEffect(() => {
    if (activeTeamNames.length === 0) setSelectedTeam('')
    else if (!activeTeamNames.includes(selectedTeam)) setSelectedTeam(activeTeamNames[0])
  }, [activeTeamNames, selectedTeam])

  const allRows = useMemo(
    () => Object.fromEntries(sortedGroupEntries(activeGroups).map(([group, teams]) => [group, standings(games, group, teams)])),
    [games, activeGroups]
  ) as Record<string, Row[]>

  const roundOptions = useMemo(
    () => [...new Set(games
      .filter(g => g.phase === 'FASE DE GRUPOS')
      .map(g => g.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? g.round.split(/[–-]/)[0].trim()))]
      .sort((a, b) => Number(a.match(/^\d+/)?.[0] ?? 0) - Number(b.match(/^\d+/)?.[0] ?? 0)),
    [games]
  )

  const filtered = games.filter(g => `${g.home} ${g.away} ${g.group}`.toLowerCase().includes(search.toLowerCase()))
  const scheduleByRound = useMemo(
    () => roundOptions.map(round => {
      const matches = games.filter(g => g.phase === 'FASE DE GRUPOS'
        && (g.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? g.round.split(/[–-]/)[0].trim()) === round)
        .sort((first, second) => first.group.localeCompare(second.group, 'pt-BR', { numeric: true, sensitivity: 'base' })
          || first.id - second.id)
      const sessions = new Map<string, Game[]>()
      matches.forEach(game => {
        const session = game.date === 'A definir' ? 'DATAS E HORÁRIOS A DEFINIR' : game.date
        sessions.set(session, [...(sessions.get(session) ?? []), game])
      })
      return { round, sessions: [...sessions.entries()] }
    }),
    [games, roundOptions]
  )
  const scheduleCarouselRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (scheduleByRound.length && !scheduleByRound.some(section => section.round === roundFilter)) {
      setRoundFilter(scheduleByRound[0].round)
    }
  }, [roundFilter, scheduleByRound])

  const selectScheduleRound = (round: string, index: number) => {
    setRoundFilter(round)
    const carousel = scheduleCarouselRef.current
    if (carousel) carousel.scrollTo({ left: index * carousel.clientWidth, behavior: 'smooth' })
  }

  const syncScheduleRound = (carousel: HTMLDivElement) => {
    const index = Math.round(carousel.scrollLeft / carousel.clientWidth)
    const section = scheduleByRound[index]
    if (section && section.round !== roundFilter) setRoundFilter(section.round)
  }
  const scheduleRoundIndex = scheduleByRound.findIndex(section => section.round === roundFilter)

  const selectedRoster = rosterDrafts[selectedTeam] || emptyRoster()
  const saveRoster = async () => {
    const nextRosters = { ...rostersByChampionship[championship], [selectedTeam]: selectedRoster.map(row => ({ ...row })) }
    try {
      await persistChampionship(championship, { rosters: nextRosters })
      setRostersByChampionship(previous => ({ ...previous, [championship]: nextRosters }))
      setRosterSaved(true)
      setCloudError('')
      window.setTimeout(() => setRosterSaved(false), 1800)
      notifySuccess(`Elenco de ${selectedTeam} salvo com sucesso.`)
    } catch (error) {
      setCloudError(`Não foi possível salvar o elenco: ${errorMessage(error)}`)
    }
  }
  const saveGroupStructure = async (nextGroups: TournamentGroups, gamesToPreserve: Game[]) => {
    const structureUnchanged = JSON.stringify(nextGroups) === JSON.stringify(groupsByChampionship[championship])
    const groupStructureGames = structureUnchanged
      ? gamesToPreserve.map(game => ({ ...game }))
      : buildGroupStageGames(nextGroups, gamesToPreserve)
    const rebuiltGames = orderGames(groupStructureGames).games
    const nextDrafts = { ...rosterDraftsByChampionship[championship] }
    Object.values(nextGroups).flat().forEach(team => { if (!nextDrafts[team]) nextDrafts[team] = emptyRoster() })
    const firstGroupGame = rebuiltGames.find(game => game.phase === 'FASE DE GRUPOS')
    try {
      await persistChampionship(championship, {
        groups: nextGroups,
        games: rebuiltGames,
        liveMatchId: firstGroupGame?.id ?? null,
        period: 1,
        matchStatus: 'live',
        clock: emptyClock,
        addedClock: emptyClock
      })
      setGroupsByChampionship(previous => ({ ...previous, [championship]: nextGroups }))
      setRosterDraftsByChampionship(previous => ({ ...previous, [championship]: nextDrafts }))
      setGamesByChampionship(previous => ({ ...previous, [championship]: rebuiltGames }))
      setSelectedLiveId(firstGroupGame?.id ?? null)
      setSelected(firstGroupGame?.id ?? null)
      setScores(firstGroupGame ? [firstGroupGame.homeScore?.toString() ?? '', firstGroupGame.awayScore?.toString() ?? ''] : ['', ''])
      setPeriod(1)
      setMatchStatus('live')
      setClockState(emptyClock)
      setAddedClockState(emptyClock)
      setCloudError('')
      notifySuccess('Grupos e equipes salvos com sucesso.')
    } catch (error) {
      const message = `Não foi possível salvar os grupos e gerar os jogos: ${errorMessage(error)}`
      setCloudError(message)
      throw new Error(message)
    }
  }
  const saveGameSchedule = async (nextGames: Game[]) => {
    const orderedSchedule = orderGames(nextGames)
    const nextLiveMatchId = selectedLiveId === null
      ? null
      : orderedSchedule.idMap.get(selectedLiveId) ?? selectedLiveId
    try {
      await persistChampionship(championship, { games: orderedSchedule.games, liveMatchId: nextLiveMatchId })
      setGamesByChampionship(previous => ({ ...previous, [championship]: orderedSchedule.games }))
      setSelected(current => current === null ? null : orderedSchedule.idMap.get(current) ?? current)
      setSelectedLiveId(nextLiveMatchId)
      setCloudError('')
      notifySuccess('Datas, horários e confrontos salvos com sucesso.')
    } catch (error) {
      const message = `Não foi possível salvar as datas e os horários: ${errorMessage(error)}`
      setCloudError(message)
      throw new Error(message)
    }
  }
  const groupStageGames = games.filter(game => game.phase === 'FASE DE GRUPOS')
  const numberOfRounds = new Set(groupStageGames.map(game => game.round.match(/^\d+/)?.[0]).filter(Boolean)).size

  return (
    <div className="app" style={{ '--primary': activeBrand.primary, '--accent': activeBrand.accent, '--secondary': activeBrand.secondary } as React.CSSProperties}>
      <header className="topbar">
        <div className="brand" onClick={() => { setSelectedChampionship(null); setTab('Visão geral') }}>
          <span className="brandCopy">
            <b>CBF - Campeonato Bacelarense de Futebol</b>
          </span>
        </div>
        <nav>
          {selectedChampionship !== null && <button className="backTop" onClick={() => setSelectedChampionship(null)}>VOLTAR</button>}
          <button className={view === 'public' ? 'active' : ''} onClick={() => changeView('public')}>Torcedor</button>
          <button className={view === 'admin' ? 'active' : ''} onClick={() => changeView('admin')}>Administração</button>
        </nav>
      </header>

      {cloudError && <div className="cloudNotice" role="alert">{cloudError}</div>}
      {successNotice && <div className="successToast" role="status" aria-live="polite">{successNotice}</div>}

      {view === 'admin' && !adminUser ? (
        authReady
          ? <AdminLogin onLogin={loginAdmin} />
          : <main className="adminLogin"><p role="status">Verificando sessão administrativa…</p></main>
      ) : selectedChampionship === null ? (
        <ChampionshipHome admin={view === 'admin'} onSelect={setSelectedChampionship} onExit={logoutAdmin} />
      ) : view === 'public' ? (
        <main>
          <section className="hero">
            <div className="heroCopy">
              <h1>{activeBrand.name}</h1>
            </div>
            <div className="heroStatus">
              <span className="dot" /> ACOMPANHAMENTO AO VIVO
            </div>
          </section>

          <div className="tabs">{tabs.map(t => <button key={t} className={tab === t ? 'selected' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>

          {championship === 'municipal' && activeTeamNames.length === 0 && (
            <section className="panel municipalEmpty">
              <h2>Competição em preparação</h2>
              <p>Os grupos e as equipes do Campeonato Municipal serão definidos pela administração.</p>
            </section>
          )}

          {tab === 'Visão geral' && (
            <>
              <div className="grid2">
                <section className="panel">
                  <PanelTitle title="Partida ao vivo" />
                  {liveGame ? (
                    <div className="liveCard">
                      <div className="liveHeader">
                        <span>{formatLiveRound(liveGame)}</span>
                      </div>

                      <div className="liveMatchup">
                        <div className="liveTeam home">{liveGame.home}</div>
                        <div className="liveGoal">{liveGame.homeScore ?? 0}</div>
                        <span className="liveVersus">X</span>
                        <div className="liveGoal">{liveGame.awayScore ?? 0}</div>
                        <div className="liveTeam away">{liveGame.away}</div>
                      </div>

                      <div className="publicClocks">
                        <div className="publicClock normal">
                          <span>{period === 1 ? '1º TEMPO' : '2º TEMPO'}</span>
                          <strong>{formatClock(clock)}</strong>
                        </div>
                        <div className="publicClock added">
                          <span>Acréscimo do {period === 1 ? '1º' : '2º'} tempo</span>
                          <strong>+{formatClock(addedClock)}</strong>
                        </div>
                      </div>
                      {matchStatus === 'halftime' && <div className="gameEnded">FIM DE 1º TEMPO</div>}
                      {matchStatus === 'finished' && <div className="gameEnded">FIM DE JOGO</div>}
                    </div>
                  ) : (
                    <p>Sem partida em andamento.</p>
                  )}
                </section>

                <section className="panel">
                  <PanelTitle title="Classificação atual" />
                  <div className="miniGroups">
                    {sortedGroupEntries(allRows).map(([group, rows]) => (
                      <div key={group}>
                        <h3>GRUPO {group}</h3>
                        {rows.map((r, i) => (
                          <div className="miniRow" key={r.team}>
                            <span>{i + 1}</span>
                            <b>{r.team}</b>
                            <strong>{r.p}</strong>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </section>
              </div>

              <section className="cards overviewStats">
                <Card title="Equipes" value={String(activeTeamNames.length)} text={`${Object.keys(activeGroups).length} grupos`} />
                <Card title="Jogos" value={String(groupStageGames.length)} text={`Fase de grupos • ${numberOfRounds} rodadas`} />
                <Card title="Próxima rodada" value={`${numberOfRounds}/${numberOfRounds}`} text="Jornadas em andamento" />
                <Card title="Atualização" value="Tempo real" text="Placares e relógio controlados pelo adm" />
              </section>
            </>
          )}

          {tab === 'Jogos' && (
            <section className="panel">
              <div className="toolbar">
                <PanelTitle title="Partidas por rodada" />
                <div className="scheduleRoundPager" aria-label="Navegação das rodadas">
                  <button
                    type="button"
                    aria-label="Rodada anterior"
                    disabled={scheduleRoundIndex <= 0}
                    onClick={() => selectScheduleRound(scheduleByRound[scheduleRoundIndex - 1].round, scheduleRoundIndex - 1)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 4-8 8 8 8" /></svg>
                  </button>
                  <strong>
                    {roundFilter || 'RODADA'}
                  </strong>
                  <button
                    type="button"
                    aria-label="Próxima rodada"
                    disabled={scheduleRoundIndex < 0 || scheduleRoundIndex >= scheduleByRound.length - 1}
                    onClick={() => selectScheduleRound(scheduleByRound[scheduleRoundIndex + 1].round, scheduleRoundIndex + 1)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 4 8 8-8 8" /></svg>
                  </button>
                </div>
              </div>

              <div
                className="scheduleCarousel"
                ref={scheduleCarouselRef}
                role="tabpanel"
                aria-label={`${roundFilter || 'Rodada'} - partidas`}
                onScroll={event => syncScheduleRound(event.currentTarget)}
              >
                {scheduleByRound.map((section, index) => (
                  <section className="roundBlock" key={section.round} aria-label={section.round} data-round-index={index}>
                    {section.sessions.map(([session, matches]) => (
                      <section className="roundSession" key={session}>
                        <h3 className="roundSessionTitle">{session}</h3>
                        <div className="roundSessionMatches">
                          {matches.map(g => (
                            <div className="scheduleRow" key={g.id}>
                              <div className="scheduleMeta">
                                <span className="num">{String(g.id).padStart(2, '0')}</span>
                                <span>{g.date}</span>
                                <span>{g.time}</span>
                              </div>
                              <b className="scheduleMatchup">
                                <span>{g.home}</span>
                                <em>x</em>
                                <span>{g.away}</span>
                              </b>
                              <span className="badge">{g.group}</span>
                              <strong>{g.homeScore !== null && g.awayScore !== null ? `${g.homeScore} × ${g.awayScore}` : '—'}</strong>
                            </div>
                          ))}
                        </div>
                      </section>
                    ))}
                  </section>
                ))}
                {!scheduleByRound.length && <p className="scheduleEmpty">Ainda não há partidas cadastradas nesta competição.</p>}
              </div>
            </section>
          )}

          {tab === 'Classificação' && (
            <section className="panel">
              <PanelTitle title="Tabela geral de classificação" />
              <div className="standingsGrid">
                {sortedGroupEntries(allRows).map(([group, rows]) => (
                  <div className="tableWrap" key={group}>
                    <div className="groupTitle">GRUPO {group}</div>
                    <table>
                      <thead>
                        <tr>
                          <th>Equipe</th>
                          <th>P</th>
                          <th>J</th>
                          <th>V</th>
                          <th>E</th>
                          <th>D</th>
                          <th>GP</th>
                          <th>GC</th>
                          <th>S</th>
                          <th>%</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r, i) => (
                          <tr key={r.team}>
                            <td><span className="pos">{i + 1}</span>{r.team}</td>
                            <td>{r.p}</td>
                            <td>{r.j}</td>
                            <td>{r.v}</td>
                            <td>{r.e}</td>
                            <td>{r.d}</td>
                            <td>{r.gp}</td>
                            <td>{r.gc}</td>
                            <td>{r.s}</td>
                            <td>{r.percent}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
              <div className="legend">P = PONTO • J = JOGO • V = VITÓRIA • E = EMPATE • D = DERROTA • GP = GOL PRÓ • GC = GOL CONTRA • S = SALDO • % = APROVEITAMENTO</div>
            </section>
          )}

          {tab === 'Mata-mata' && <Knockout games={games} allRows={allRows} />}

          {(tab === 'Artilharia' || tab === 'Cartões') && (
            <section className="empty panel">
              <div className="bigIcon">⚽</div>
              <h2>{tab}</h2>
              <p>Esta área será alimentada com estatísticas individuais quando o banco de jogadores estiver conectado.</p>
            </section>
          )}
        </main>
      ) : (
        <Admin
          games={games}
          selected={selected}
          setSelected={setSelected}
          selectedGame={selectedGame}
          scores={scores}
          setScores={setScores}
          saveGame={saveGame}
          saved={saved}
          colors={{ primary: activeBrand.primary, accent: activeBrand.accent, secondary: activeBrand.secondary }}
          setColors={updateBrand}
          selectedTeam={selectedTeam}
          setSelectedTeam={setSelectedTeam}
          rosterDraft={rosterDrafts[selectedTeam] || emptyRoster()}
          updateRosterRow={(index, key, value) => setRosterDraftsByChampionship(prev => {
            const roster = [...(prev[championship][selectedTeam] || emptyRoster())]
            roster[index] = { ...roster[index], [key]: value }
            return { ...prev, [championship]: { ...prev[championship], [selectedTeam]: roster } }
          })}
          saveRoster={saveRoster}
          rosterSaved={rosterSaved}
          selectedLiveId={selectedLiveId}
          setSelectedLiveId={updateLiveMatch}
          period={period}
          matchStatus={matchStatus}
          finishPeriod={finishPeriod}
          clock={clock}
          setClock={setClock}
          addedClock={addedClock}
          setAddedClock={setAddedClock}
          brandName={activeBrand.short}
          allRows={allRows}
          onPrint={preparePrint}
          teams={activeTeamNames}
          groupsConfig={activeGroups}
          onSaveGroups={saveGroupStructure}
          onSaveSchedule={saveGameSchedule}
        />
      )}

      <PrintDocument
        target={printTarget}
        brand={activeBrand}
        allRows={allRows}
        rosters={rosters}
        teams={activeTeamNames}
        generatedAt={printGeneratedAt}
      />

    </div>
  )
}

function Card({ title, value, text }: { title: string, value: string, text: string }) {
  return <div className="card"><span>{title}</span><strong>{value}</strong><small>{text}</small></div>
}

function PanelTitle({ title }: { title: string }) {
  return <div className="panelTitle"><h2>{title}</h2></div>
}

function GameCard({ g }: { g: Game }) {
  return (
    <div className="gameCard">
      <div>
        <span>JG {String(g.id).padStart(2, '0')} • GRUPO {g.group}</span>
        <small>{g.date} • {g.time}</small>
      </div>
      <b>{g.home}<em>{g.homeScore !== null ? g.homeScore : '–'}</em></b>
      <b>{g.away}<em>{g.awayScore !== null ? g.awayScore : '–'}</em></b>
    </div>
  )
}

function Knockout({ games, allRows }: { games: Game[], allRows: Record<string, Row[]> }) {
  const stages = [...new Set(games.filter(game => game.phase !== 'FASE DE GRUPOS').map(game => game.phase))]
  const stageTitle = (phase: string) => phase === 'OITAVAS DE FINAIS' ? 'OITAVAS DE FINAL'
    : phase === 'QUARTAS DE FINAIS' ? 'QUARTAS DE FINAL'
    : phase
  return (
    <section className="panel">
      <PanelTitle title="Chaveamento do mata-mata" />
      <div className="bracket">
        {stages.map(phase => {
          const stageGames = games.filter(game => game.phase === phase)
          return stageGames.length > 0 ? <Bracket key={phase} title={stageTitle(phase)} games={stageGames} allGames={games} rows={allRows} /> : null
        })}
      </div>
    </section>
  )
}

function Bracket({ title, games, allGames, rows }: { title: string, games: Game[], allGames: Game[], rows: Record<string, Row[]> }) {
  return (
    <div className="bracketCol">
      <h3>{title}</h3>
      {games.sort((a, b) => a.id - b.id).map(g => {
        return (
          <div className="match" key={g.id}>
            <small>JG {g.id} • {g.date} {g.time}</small>
            <span>{resolveKnockoutTeam(g.home, allGames, rows)}</span>
            <span>{resolveKnockoutTeam(g.away, allGames, rows)}</span>
          </div>
        )
      })}
    </div>
  )
}

function Admin({
  games,
  selected,
  setSelected,
  selectedGame,
  scores,
  setScores,
  saveGame,
  saved,
  colors,
  setColors,
  selectedTeam,
  setSelectedTeam,
  rosterDraft,
  updateRosterRow,
  saveRoster,
  rosterSaved,
  brandName,
  allRows,
  onPrint,
  teams,
  groupsConfig,
  onSaveGroups,
  onSaveSchedule,
  selectedLiveId,
  setSelectedLiveId,
  period,
  matchStatus,
  finishPeriod,
  clock,
  setClock,
  addedClock,
  setAddedClock
}: {
  games: Game[]
  selected: number | null
  setSelected: (x: number | null) => void
  selectedGame?: Game
  scores: [string, string]
  setScores: (x: [string, string]) => void
  saveGame: () => Promise<void>
  saved: boolean
  colors: { primary: string, accent: string, secondary: string }
  setColors: (x: Partial<BrandingSettings>) => Promise<void>
  selectedTeam: string
  setSelectedTeam: (x: string) => void
  rosterDraft: RosterRow[]
  updateRosterRow: (index: number, key: keyof RosterRow, value: string) => void
  saveRoster: () => Promise<void>
  rosterSaved: boolean
  brandName: string
  allRows: Record<string, Row[]>
  onPrint: (target: 'groups' | 'rosters') => void
  teams: string[]
  groupsConfig: TournamentGroups
  onSaveGroups: (groups: TournamentGroups, games: Game[]) => Promise<void>
  onSaveSchedule: (games: Game[]) => Promise<void>
  selectedLiveId: number | null
  setSelectedLiveId: (x: number | null) => Promise<void>
  period: MatchPeriod
  matchStatus: MatchStatus
  finishPeriod: () => Promise<void>
  clock: ClockState
  setClock: (x: ClockState | ((prev: ClockState) => ClockState)) => void
  addedClock: ClockState
  setAddedClock: (x: ClockState | ((prev: ClockState) => ClockState)) => void
}) {
  const [adminTab, setAdminTab] = useState<'management' | 'groups'>('management')
  const groupStageGames = games.filter(g => g.phase === 'FASE DE GRUPOS')
  const roundNumbers = [...new Set(groupStageGames
    .map(g => g.round.match(/^\d+/)?.[0])
    .filter((round): round is string => Boolean(round)))].sort((a, b) => Number(a) - Number(b))
  const [liveRound, setLiveRound] = useState(() => roundNumbers[roundNumbers.length - 1] ?? '')
  const hasKnockout = games.some(game => game.phase !== 'FASE DE GRUPOS')
  const selectedRound = roundNumbers.includes(liveRound) ? liveRound : roundNumbers[roundNumbers.length - 1] ?? ''
  const showingKnockout = liveRound === 'MATA-MATA' && hasKnockout
  const roundGames = (showingKnockout
    ? games.filter(game => game.phase !== 'FASE DE GRUPOS')
    : groupStageGames.filter(g => g.round.match(/^\d+/)?.[0] === selectedRound))
    .sort((first, second) => first.group.localeCompare(second.group, 'pt-BR', { numeric: true, sensitivity: 'base' })
      || first.id - second.id)

  const selectLiveRound = (round: string) => {
    const firstGame = round === 'MATA-MATA'
      ? games.find(game => game.phase !== 'FASE DE GRUPOS')
      : groupStageGames.find(game => game.round.match(/^\d+/)?.[0] === round)
    setLiveRound(round)
    setSelectedLiveId(firstGame?.id ?? null)
    setSelected(firstGame?.id ?? null)
  }

  useEffect(() => {
    if (selectedLiveId !== null && selected !== selectedLiveId) setSelected(selectedLiveId)
  }, [selected, selectedLiveId, setSelected])

  useEffect(() => {
    if (roundGames.length > 0 && !roundGames.some(g => g.id === selectedLiveId)) {
      setSelectedLiveId(roundGames[0].id)
    }
  }, [roundGames, selectedLiveId, setAddedClock, setClock, setSelectedLiveId])

  const liveGame = games.find(g => g.id === selectedLiveId) || games.find(g => g.phase === 'FASE DE GRUPOS') || null
  const selectedHome = selectedGame ? resolveKnockoutTeam(selectedGame.home, games, allRows) : ''
  const selectedAway = selectedGame ? resolveKnockoutTeam(selectedGame.away, games, allRows) : ''

  return (
    <main className="admin">
      <div className="adminHead">
        <div>
          <span className="eyebrow">PAINEL ADMINISTRATIVO</span>
          <h1>Gestão • {brandName}</h1>
        </div>
        <div className="adminExportActions">
          <button className="ghost" onClick={() => onPrint('groups')}>PDF classificação</button>
          <button className="ghost" onClick={() => onPrint('rosters')}>PDF elencos</button>
        </div>
      </div>

      <div className="adminSectionTabs" role="tablist" aria-label="Seções administrativas">
        <button type="button" role="tab" aria-selected={adminTab === 'management'} className={adminTab === 'management' ? 'selected' : ''} onClick={() => setAdminTab('management')}>Painel de gestão</button>
        <button type="button" role="tab" aria-selected={adminTab === 'groups'} className={adminTab === 'groups' ? 'selected' : ''} onClick={() => setAdminTab('groups')}>Grupos e equipes</button>
      </div>

      {adminTab === 'groups' ? (
        <GroupEditor groupsConfig={groupsConfig} games={games} onSave={onSaveGroups} onSaveSchedule={onSaveSchedule} />
      ) : (
      <div className="adminGrid">
        <section className="panel">
          <PanelTitle title="Resultado da partida selecionada" />

          {selectedGame && (
            <>
              <div className="linkedMatchLabel">JG {String(selectedGame.id).padStart(2, '0')} • {selectedGame.round}</div>
              <div className="scoreEditor">
                <div>
                  <b>{selectedHome}</b>
                    <input aria-label={`Gols de ${selectedHome}`} type="number" min="0" value={scores[0]} onChange={e => setScores([e.target.value, scores[1]])} />
                </div>
                <strong>×</strong>
                <div>
                  <b>{selectedAway}</b>
                  <input aria-label={`Gols de ${selectedAway}`} type="number" min="0" value={scores[1]} onChange={e => setScores([scores[0], e.target.value])} />
                </div>
              </div>
            </>
          )}

          {!selectedGame && <p className="hint">Escolha a rodada e a partida no painel Tempo real para lançar o placar.</p>}
          <button className="primaryBtn" onClick={saveGame} disabled={!selectedGame}>Salvar resultado</button>
          {saved && <div className="success">✓ Resultado salvo. A classificação é recalculada automaticamente.</div>}
        </section>

        <section className="panel">
          <PanelTitle title="Tempo real" />
          <div className="liveRoundControls">
            <label>
              Rodada
              <select
                aria-label="Rodada do campeonato"
                value={selectedRound}
                disabled={roundNumbers.length === 0}
                onChange={event => selectLiveRound(event.target.value)}
              >
                {roundNumbers.length === 0 && <option value="">Nenhuma rodada disponível</option>}
                {roundNumbers.map(round => <option key={round} value={round}>Rodada {round}</option>)}
              </select>
            </label>
            {hasKnockout && (
              <button
                type="button"
                className={`knockoutRoundButton ${showingKnockout ? 'selected' : ''}`}
                aria-pressed={showingKnockout}
                onClick={() => selectLiveRound('MATA-MATA')}
              >
                Mata-mata
              </button>
            )}
          </div>
          <label>
            Partida ao vivo
            <select value={selectedLiveId ?? ''} onChange={e => {
              const gameId = Number(e.target.value) || null
              setSelectedLiveId(gameId)
              setSelected(gameId)
            }}>
              <option value="">Selecione...</option>
              {roundGames.map(g => (
                <option value={g.id} key={g.id}>JG {String(g.id).padStart(2, '0')} — {g.home} x {g.away}</option>
              ))}
            </select>
          </label>

          <div className="clockControls">
            <section className="clockControl">
              <div className="clockControlTitle">
                <span>{period === 1 ? '1º TEMPO' : '2º TEMPO'}</span>
                <strong>{formatClock(clock)}</strong>
              </div>
              <div className="clockControlActions">
                <button className="primaryBtn" disabled={clock.finished} onClick={() => setClock(prev => ({ ...prev, running: !prev.running }))}>
                  {clock.running ? 'Pausar' : 'Iniciar / retomar'}
                </button>
                <button className="ghost" disabled={clock.finished} onClick={() => setClock(prev => ({ ...prev, running: false, finished: true }))}>
                  Encerrar {period === 1 ? '1º' : '2º'} tempo
                </button>
              </div>
            </section>
            <section className="clockControl addedControl">
              <div className="clockControlTitle">
                <span>Acréscimo do {period === 1 ? '1º' : '2º'} tempo</span>
                <strong>+{formatClock(addedClock)}</strong>
              </div>
              <div className="clockControlActions">
                <button className="primaryBtn" disabled={matchStatus === 'finished' || !clock.finished || addedClock.running || addedClock.finished} onClick={() => setAddedClock(prev => ({ ...prev, running: true }))}>
                  {addedClock.running ? 'Acréscimo em andamento' : 'Iniciar acréscimo'}
                </button>
                <button className="ghost" disabled={!clock.finished || matchStatus === 'finished'} onClick={() => { void finishPeriod() }}>
                  {period === 1 ? 'Fim de 1º tempo' : 'Fim de jogo e salvar placar'}
                </button>
              </div>
            </section>
          </div>

          {liveGame && (
            <div className="liveSummary">
              <strong>{liveGame.home}</strong>
              <span>{liveGame.homeScore ?? 0} x {liveGame.awayScore ?? 0}</span>
              <strong>{liveGame.away}</strong>
            </div>
          )}
        </section>

        <section className="panel">
          <PanelTitle title="Elenco por time" />
          <label className="rosterTeamSelect">
            Elenco
            <select aria-label="Selecionar elenco" value={selectedTeam} onChange={event => setSelectedTeam(event.target.value)}>
              {teams.map(team => <option key={team} value={team}>{team}</option>)}
            </select>
          </label>
          <div className="rosterTableWrap">
            <table className="rosterTable">
              <thead><tr><th>#</th><th>Posição</th><th>Nome</th></tr></thead>
              <tbody>
                {rosterDraft.map((row, index) => (
                  <tr key={`${selectedTeam}-${index}`}>
                    <td>{index < 20 ? String(index + 1).padStart(2, '0') : 'CT'}</td>
                    <td>{index === 20 ? <span className="coachPosition">Técnico</span> : (
                      <select aria-label={`Posição do jogador ${index + 1}`} value={row.position} onChange={event => updateRosterRow(index, 'position', event.target.value)}>
                        <option value="">Escolher...</option>
                        {positions.map(position => <option key={position} value={position}>{position}</option>)}
                      </select>
                    )}</td>
                    <td><input aria-label={`Nome ${index < 20 ? `do jogador ${index + 1}` : 'do técnico'}`} value={row.name} onChange={event => updateRosterRow(index, 'name', event.target.value)} placeholder={index < 20 ? 'Nome do jogador' : 'Nome do técnico'} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button className="primaryBtn saveRosterButton" onClick={saveRoster}>Salvar elenco</button>
          {rosterSaved && <div className="success">Elenco de {selectedTeam} salvo.</div>}
        </section>

        <section className="panel">
          <PanelTitle title="Identidade visual" />
          <p className="hint">Defina as cores que identificam esta competição.</p>
          <div className="colorFields">
            <label>Cor principal<input type="color" value={colors.primary} onChange={e => setColors({ ...colors, primary: e.target.value })} /></label>
            <label>Cor de destaque<input type="color" value={colors.accent} onChange={e => setColors({ ...colors, accent: e.target.value })} /></label>
            <label>Cor secundária<input type="color" value={colors.secondary} onChange={e => setColors({ ...colors, secondary: e.target.value })} /></label>
          </div>
        </section>
      </div>
      )}
    </main>
  )
}

export default App

function AdminLogin({ onLogin }: { onLogin: (email: string, password: string) => Promise<void> }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await onLogin(email.trim(), password)
    } catch (loginError) {
      setError(authErrorMessage(loginError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="adminLogin">
      <div className="loginCard">
        <h1>Painel do Administrador</h1>
        <p>Entre para escolher e gerenciar um campeonato.</p>
        <form onSubmit={submit}>
          <label>E-mail<input type="email" autoComplete="username" required value={email} onChange={event => setEmail(event.target.value)} /></label>
          <label>Senha
            <span className="passwordInput">
              <input type={showPassword ? 'text' : 'password'} autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} />
              <button
                className="passwordToggle"
                type="button"
                aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                aria-pressed={showPassword}
                onClick={() => setShowPassword(visible => !visible)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
                  <circle cx="12" cy="12" r="3" />
                  {showPassword && <path d="m4 4 16 16" />}
                </svg>
              </button>
            </span>
          </label>
          <button className="primaryBtn" type="submit" disabled={busy}>{busy ? 'Entrando…' : 'Entrar'}</button>
        </form>
        {error && <div className="loginError" role="alert">{error}</div>}
      </div>
    </main>
  )
}

function ChampionshipHome({ admin, onSelect, onExit }: {
  admin: boolean
  onSelect: (championship: ChampionshipId) => void
  onExit: () => void
}) {
  const choices: { id: ChampionshipId, title: string, description: string }[] = [
    { id: 'ruins', title: 'Campeonato dos Ruins', description: 'Fase de grupos, classificação e mata-mata' },
    { id: 'municipal', title: 'Campeonato Municipal', description: 'Área própria para a competição municipal' }
  ]

  return (
    <main className="cbfHome">
      <div className="cbfHomeHeading">
        <span className="eyebrow">{admin ? 'ÁREA ADMINISTRATIVA' : 'BEM-VINDO'}</span>
        <h1>Campeonato Bacelarense de Futebol</h1>
        <p>{admin ? 'GERENCIAR COMPETIÇÃO' : 'CAMPEONATOS'}</p>
        {admin && <div className="adminChooserActions"><span>Sessão administrativa</span><button className="adminExit" onClick={onExit}>Sair</button></div>}
      </div>

      <section className="championshipChoices" aria-label="Escolha do campeonato">
        {choices.map((choice, index) => (
            <button className={`championshipChoice ${choice.id}`} key={choice.id} onClick={() => onSelect(choice.id)}>
              <span className="choiceIndex">0{index + 1}</span>
              <span className="choiceCopy">
                <strong>{choice.title}</strong>
                <small>{choice.description}</small>
              </span>
              <span className="choiceAction">{admin ? 'Gerenciar' : 'Acessar'} <b>›</b></span>
            </button>
        ))}
      </section>
    </main>
  )
}

function GroupEditor({ groupsConfig, games, onSave, onSaveSchedule }: {
  groupsConfig: TournamentGroups
  games: Game[]
  onSave: (groups: TournamentGroups, games: Game[]) => Promise<void>
  onSaveSchedule: (games: Game[]) => Promise<void>
}) {
  const [draft, setDraft] = useState<TournamentGroups>(groupsConfig)
  const [scheduleDraft, setScheduleDraft] = useState<Game[]>(games)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [scheduleBusy, setScheduleBusy] = useState(false)

  useEffect(() => setDraft(groupsConfig), [groupsConfig])
  useEffect(() => setScheduleDraft(games), [games])

  const availableScheduleRounds = [...new Set(games
    .filter(game => game.phase === 'FASE DE GRUPOS')
    .map(game => game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round))]
    .sort((first, second) => Number(first.match(/^\d+/)?.[0] ?? 0) - Number(second.match(/^\d+/)?.[0] ?? 0))

  const renameGroup = (previous: string, next: string) => {
    const name = next.trim() || previous
    setDraft(current => {
      if (name !== previous && current[name]) return current
      return Object.fromEntries(Object.entries(current).map(([group, teams]) => [group === previous ? name : group, teams]))
    })
  }
  const updateTeam = (group: string, index: number, value: string) => setDraft(current => ({
    ...current,
    [group]: current[group].map((team, teamIndex) => teamIndex === index ? value : team)
  }))
  const addGroup = () => {
    let index = Object.keys(draft).length + 1
    let name = `Grupo ${index}`
    while (draft[name]) name = `Grupo ${++index}`
    setDraft(current => ({ ...current, [name]: [] }))
  }
  const save = async () => {
    const clean = Object.fromEntries(Object.entries(draft).map(([group, teams]) => [group.trim(), teams.map(team => team.trim()).filter(Boolean)]))
    const groupNames = Object.keys(clean).map(group => group.toLocaleLowerCase())
    const teamLabels = Object.values(clean).flat().map(team => team.toLocaleLowerCase())
    if (groupNames.some(name => !name) || new Set(groupNames).size !== groupNames.length) {
      window.alert('Cada grupo precisa ter um nome não vazio e diferente.')
      return
    }
    if (new Set(teamLabels).size !== teamLabels.length) {
      window.alert('Cada equipe precisa ter um nome diferente, inclusive entre grupos.')
      return
    }
    setError('')
    setBusy(true)
    try {
      await onSave(clean, scheduleDraft)
      setSaved(true)
      window.setTimeout(() => setSaved(false), 1800)
    } catch (saveError) {
      setError(errorMessage(saveError))
    } finally {
      setBusy(false)
    }
  }

  const updateSchedule = (id: number, key: 'date' | 'time' | 'home' | 'away' | 'round', value: string) => {
    setScheduleDraft(current => current.map(game => {
      if (game.id !== id) return game
      const updated = { ...game, [key]: value }
      return updated.home !== game.home || updated.away !== game.away
        ? { ...updated, homeScore: null, awayScore: null }
        : updated
    }))
  }
  const addScheduleGame = (round: string, group: string) => {
    const groupTeams = groupsConfig[group] ?? []
    const scheduledTeams = new Set(scheduleDraft
      .filter(game => game.phase === 'FASE DE GRUPOS'
        && game.group === group
        && (game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round) === round)
      .flatMap(game => [game.home, game.away]))
    const availableTeams = groupTeams.filter(team => !scheduledTeams.has(team))
    if (availableTeams.length < 2) return
    const nextId = Math.max(0, ...scheduleDraft.map(game => game.id)) + 1
    setScheduleDraft(current => [...current, {
      id: nextId,
      date: 'A definir',
      time: 'A definir',
      home: availableTeams[0],
      away: availableTeams[1],
      group,
      phase: 'FASE DE GRUPOS',
      round,
      homeScore: null,
      awayScore: null
    }])
  }
  const removeScheduleGame = (game: Game) => {
    if (!window.confirm(`Remover JG ${String(game.id).padStart(2, '0')} (${game.home} x ${game.away}) da edição pendente?`)) return
    setScheduleDraft(current => current.filter(item => item.id !== game.id))
  }
  const saveSchedule = async () => {
    const oddGroup = sortedGroupEntries(groupsConfig).find(([, teams]) => teams.length % 2 !== 0)
    if (oddGroup) {
      setError(`${oddGroup[0]} tem um número ímpar de equipes. Para todas jogarem em cada rodada, adicione uma equipe ou ajuste a composição do grupo.`)
      return
    }
    const invalidMatchup = scheduleDraft.find(game => {
      if (game.phase !== 'FASE DE GRUPOS') return false
      const groupTeams = groupsConfig[game.group] ?? []
      return !groupTeams.includes(game.home) || !groupTeams.includes(game.away) || game.home === game.away
    })
    if (invalidMatchup) {
      setError(`Jogo ${String(invalidMatchup.id).padStart(2, '0')}: escolha duas equipes diferentes pertencentes ao grupo selecionado.`)
      return
    }
    const scheduledTeamsByRound = new Map<string, Set<string>>()
    for (const game of scheduleDraft.filter(item => item.phase === 'FASE DE GRUPOS')) {
      const round = game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round
      const teams = scheduledTeamsByRound.get(round) ?? new Set<string>()
      if (teams.has(game.home) || teams.has(game.away)) {
        setError(`A equipe ${teams.has(game.home) ? game.home : game.away} aparece mais de uma vez na ${round.toLocaleLowerCase()}.`)
        return
      }
      teams.add(game.home)
      teams.add(game.away)
      scheduledTeamsByRound.set(round, teams)
    }
    if (scheduleDraft.some(game => game.phase === 'FASE DE GRUPOS' && !(groupsConfig[game.group]?.length))) {
      setError('Cada jogo da fase de grupos precisa estar associado a um grupo com equipes cadastradas.')
      return
    }
    for (const round of availableScheduleRounds) {
      for (const [group, groupTeams] of sortedGroupEntries(groupsConfig)) {
        if (!groupTeams.length) continue
        const teamsInRound = new Set(scheduleDraft
          .filter(game => game.phase === 'FASE DE GRUPOS'
            && (game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round) === round
            && game.group === group)
          .flatMap(game => [game.home, game.away]))
        const missingTeams = groupTeams.filter(team => !teamsInRound.has(team))
        if (missingTeams.length) {
          setError(`${round}: faltam partidas do ${group} para ${missingTeams.join(', ')}. Ajuste os confrontos e a rodada para que todas as equipes joguem.`)
          return
        }
      }
    }
    setError('')
    setScheduleBusy(true)
    try {
      const scheduledGames = scheduleDraft.map(game => ({
        ...game,
        date: game.date.trim() || 'A definir',
        time: game.time.trim() || 'A definir'
      }))
      await onSaveSchedule(scheduledGames)
      setScheduleDraft(scheduledGames)
    } catch (saveError) {
      setError(errorMessage(saveError))
    } finally {
      setScheduleBusy(false)
    }
  }

  return (
    <section className="panel groupEditor">
      <div className="groupEditorHeading">
        <div><PanelTitle title="Grupos e equipes" /><p>Crie quantos grupos precisar e edite os existentes. Salvar recria a tabela de jogos.</p></div>
        <button className="ghost" onClick={addGroup}>+ Adicionar grupo</button>
      </div>
      <div className="groupEditorGrid">
        {sortedGroupEntries(draft).map(([group, teams]) => (
          <section className="groupEditorCard" key={group}>
            <div className="groupEditorCardHead">
              <label>Nome do grupo<input value={group} onChange={event => renameGroup(group, event.target.value)} /></label>
              <button className="removeGroupButton" aria-label={`Remover grupo ${group}`} onClick={() => setDraft(current => Object.fromEntries(Object.entries(current).filter(([name]) => name !== group)))}>Remover</button>
            </div>
            <div className="groupTeamsEditor">
              {teams.map((team, index) => (
                <div className="groupTeamEditorRow" key={`${group}-${index}`}>
                  <span>{String(index + 1).padStart(2, '0')}</span>
                  <input aria-label={`Equipe ${index + 1} do grupo ${group}`} value={team} placeholder="Nome da equipe" onChange={event => updateTeam(group, index, event.target.value)} />
                  <button aria-label={`Remover equipe ${team || index + 1}`} onClick={() => setDraft(current => ({ ...current, [group]: current[group].filter((_, teamIndex) => teamIndex !== index) }))}>×</button>
                </div>
              ))}
            </div>
            <button className="addTeamButton" onClick={() => setDraft(current => ({ ...current, [group]: [...current[group], ''] }))}>+ Adicionar equipe</button>
          </section>
        ))}
      </div>
      <section className="gameScheduleEditor">
        <div className="gameScheduleHeading">
          <div>
            <PanelTitle title="Datas e horários dos jogos" />
            <p>Escolha os confrontos de cada rodada e informe a data no formato DD/MM e o horário HHhMM (ex.: 26/09 e 14h30). Cada equipe pode jogar uma vez por rodada.</p>
          </div>
        </div>
        {scheduleDraft.length > 0 ? (
          <>
            <div className="gameScheduleList">
              {[...new Set(scheduleDraft.filter(game => game.phase === 'FASE DE GRUPOS').map(game =>
                game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round
              ))].sort((first, second) =>
                Number(first.match(/^\d+/)?.[0] ?? 0) - Number(second.match(/^\d+/)?.[0] ?? 0)
              ).map(round => (
                <section className="gameScheduleRound" key={round}>
                  <h3>{round}</h3>
                  {sortedGroupEntries(groupsConfig).map(([group]) => {
                    const groupGames = scheduleDraft.filter(game => game.phase === 'FASE DE GRUPOS'
                      && game.group === group
                      && (game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round) === round
                    ).sort((first, second) => first.id - second.id)
                    const playedTeams = new Set(groupGames.flatMap(game => [game.home, game.away]))
                    const canAddGame = (groupsConfig[group] ?? []).filter(team => !playedTeams.has(team)).length >= 2
                    return (
                    <div className="gameScheduleGroup" key={`${round}-${group}`}>
                      <h4>{group}</h4>
                      {groupGames.map(game => (
                    <div className="gameScheduleRow" key={game.id}>
                      <span className="gameScheduleNumber">
                        JG {String(game.id).padStart(2, '0')}
                        <button
                          type="button"
                          className="scheduleRemoveGame"
                          aria-label={`Remover jogo ${game.id}`}
                          onClick={() => removeScheduleGame(game)}
                        >
                          ×
                        </button>
                      </span>
                      <label>Grupo
                        <select
                          aria-label={`Grupo do jogo ${game.id}`}
                          value={game.group}
                          onChange={event => {
                            const nextGroup = event.target.value
                            const nextTeams = groupsConfig[nextGroup] ?? []
                            setScheduleDraft(current => current.map(item => item.id === game.id
                              ? {
                                  ...item,
                                  group: nextGroup,
                                  home: nextTeams[0] ?? '',
                                  away: nextTeams.find(team => team !== nextTeams[0]) ?? '',
                                  homeScore: null,
                                  awayScore: null
                                }
                              : item
                            ))
                          }}
                        >
                          {sortedGroupEntries(groupsConfig).map(([group]) => <option key={group} value={group}>{group}</option>)}
                        </select>
                      </label>
                      <label>Rodada
                        <select
                          aria-label={`Rodada do jogo ${game.id}`}
                          value={game.round.match(/^\d+ª?\s+RODADA/i)?.[0] ?? game.round}
                          onChange={event => updateSchedule(game.id, 'round', event.target.value)}
                        >
                          {availableScheduleRounds.map(round => <option key={round} value={round}>{round}</option>)}
                        </select>
                      </label>
                      <label>Mandante
                        <select
                          aria-label={`Mandante do jogo ${game.id}`}
                          value={game.home}
                          onChange={event => updateSchedule(game.id, 'home', event.target.value)}
                        >
                          {(groupsConfig[game.group] ?? []).map(team => <option key={team} value={team}>{team}</option>)}
                        </select>
                      </label>
                      <label>Visitante
                        <select
                          aria-label={`Visitante do jogo ${game.id}`}
                          value={game.away}
                          onChange={event => updateSchedule(game.id, 'away', event.target.value)}
                        >
                          {(groupsConfig[game.group] ?? []).map(team => <option key={team} value={team}>{team}</option>)}
                        </select>
                      </label>
                      <label>Data
                        <input
                          aria-label={`Data do jogo ${game.id}`}
                          inputMode="numeric"
                          maxLength={5}
                          pattern="\d{2}/\d{2}"
                          placeholder="26/09"
                          value={game.date === 'A definir' ? '' : game.date}
                          onChange={event => updateSchedule(game.id, 'date', event.target.value)}
                        />
                      </label>
                      <label>Horário
                        <input
                          aria-label={`Horário do jogo ${game.id}`}
                          inputMode="numeric"
                          maxLength={5}
                          pattern="(?:[01]\d|2[0-3])h[0-5]\d"
                          placeholder="14h30"
                          value={game.time === 'A definir' ? '' : game.time}
                          onChange={event => updateSchedule(game.id, 'time', event.target.value)}
                        />
                      </label>
                    </div>
                      ))}
                      <button
                        type="button"
                        className="addTeamButton"
                        disabled={!canAddGame}
                        onClick={() => addScheduleGame(round, group)}
                      >
                        + Adicionar jogo
                      </button>
                    </div>
                  )})}
                </section>
              ))}
            </div>
            <div className="groupEditorFooter">
              <button className="primaryBtn" onClick={saveSchedule} disabled={scheduleBusy}>{scheduleBusy ? 'Salvando…' : 'Salvar datas e horários'}</button>
            </div>
          </>
        ) : (
          <p className="gameScheduleEmpty">Salve os grupos e as equipes para gerar os jogos e cadastrar as datas e os horários.</p>
        )}
      </section>
      <div className="groupEditorFooter">
        <button className="primaryBtn" onClick={save} disabled={busy}>{busy ? 'Salvando…' : 'Salvar estrutura e gerar jogos'}</button>
        {saved && <span className="success">Estrutura salva e calendário atualizado.</span>}
      </div>
      {error && <div className="loginError" role="alert">{error}</div>}
    </section>
  )
}

function MunicipalAdmin({ brand, groupsConfig, games, onSaveGroups, onSaveSchedule, onBrandChange, onHome }: {
  brand: BrandingSettings
  groupsConfig: TournamentGroups
  games: Game[]
  onSaveGroups: (groups: TournamentGroups, games: Game[]) => Promise<void>
  onSaveSchedule: (games: Game[]) => Promise<void>
  onBrandChange: (changes: Partial<BrandingSettings>) => void
  onHome: () => void
}) {
  return (
    <main className="admin">
      <div className="adminHead">
        <div><span className="eyebrow">PAINEL ADMINISTRATIVO</span><h1>Gestão • Campeonato Municipal</h1></div>
        <button className="ghost" onClick={onHome}>Escolher campeonato</button>
      </div>
      <section className="panel municipalSetup">
        <PanelTitle title="Identidade do campeonato municipal" />
        <p>Os grupos, equipes e partidas do municipal ainda não foram informados. Configure o nome e as cores do campeonato aqui.</p>
        <label>Nome do campeonato<input value={brand.name} onChange={event => onBrandChange({ name: event.target.value })} /></label>
        <div className="colorFields">
          <label>Cor principal<input type="color" value={brand.primary} onChange={event => onBrandChange({ primary: event.target.value })} /></label>
          <label>Cor de destaque<input type="color" value={brand.accent} onChange={event => onBrandChange({ accent: event.target.value })} /></label>
          <label>Cor secundária<input type="color" value={brand.secondary} onChange={event => onBrandChange({ secondary: event.target.value })} /></label>
        </div>
      </section>
      <GroupEditor groupsConfig={groupsConfig} games={games} onSave={onSaveGroups} onSaveSchedule={onSaveSchedule} />
    </main>
  )
}

function PrintDocument({ target, brand, allRows, rosters, teams, generatedAt }: {
  target: 'groups' | 'rosters' | null
  brand: BrandingSettings
  allRows: Record<string, Row[]>
  rosters: TeamRosters
  teams: string[]
  generatedAt: string
}) {
  return (
    <div
      className={`printDocument ${target ? 'printVisible' : 'printHidden'}`}
      style={{ '--print-primary': brand.primary, '--print-accent': brand.accent } as React.CSSProperties}
    >
      <header className="printHeader">
        <div className="printBrandMark" aria-hidden="true">CBF</div>
        <div className="printBrandCopy">
          <strong>Campeonato Bacelarense de Futebol</strong>
          <span>{brand.short}</span>
        </div>
        <time className="printGeneratedAt">Gerado em<strong>{generatedAt}</strong></time>
      </header>
      {target === 'groups' ? (
        <>
          <h1>Classificação <span>Por grupos</span></h1>
          {sortedGroupEntries(allRows).map(([group, rows]) => (
            <section className="printGroup" key={group}>
              <h2>Grupo {group}</h2>
              <table className="printStandingsTable">
                <colgroup>
                  <col className="printTeamColumn" />
                  {Array.from({ length: 9 }, (_, index) => <col key={index} className="printStatColumn" />)}
                </colgroup>
                <thead><tr><th>Equipe</th><th>P</th><th>J</th><th>V</th><th>E</th><th>D</th><th>GP</th><th>GC</th><th>Saldo</th><th>%</th></tr></thead>
                <tbody>{rows.map(row => <tr key={row.team}><td>{row.team}</td><td>{row.p}</td><td>{row.j}</td><td>{row.v}</td><td>{row.e}</td><td>{row.d}</td><td>{row.gp}</td><td>{row.gc}</td><td>{row.s}</td><td>{row.percent}%</td></tr>)}</tbody>
              </table>
            </section>
          ))}
        </>
      ) : target === 'rosters' ? (
        <>
          <h1>Elencos das equipes</h1>
          {teams.map(team => (
            <section className="printRoster" key={team}>
              <h2>{team}</h2>
              <table className="printRosterTable">
                <colgroup><col className="printNumberColumn" /><col className="printPositionColumn" /><col className="printNameColumn" /></colgroup>
                <thead><tr><th>#</th><th>Posição</th><th>Nome</th></tr></thead>
                <tbody>{(rosters[team] || emptyRoster()).map((row, index) => <tr key={index}><td>{index < 20 ? index + 1 : 'CT'}</td><td>{row.position}</td><td>{row.name}</td></tr>)}</tbody>
              </table>
            </section>
          ))}
        </>
      ) : null}
    </div>
  )
}