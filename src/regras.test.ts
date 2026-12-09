import { describe, expect, it } from 'vitest'
import {
  buildGroupStageGames,
  displayClock,
  orderGames,
  resolveKnockoutTeam,
  standings
} from './App'
import type { Game } from './data'

describe('Regras de Negócio e Domínio Esportivo', () => {
  it('RF11 - Calcula pontos, saldo de gols, aproveitamento e ordenação da classificação', () => {
    const equipes = ['Time A', 'Time B', 'Time C']
    const jogos: Game[] = [
      { id: 1, date: '10/10', time: '16:00', home: 'Time A', away: 'Time B', group: 'A', phase: 'FASE DE GRUPOS', round: '1ª RODADA', homeScore: 3, awayScore: 1 },
      { id: 2, date: '11/10', time: '16:00', home: 'Time B', away: 'Time C', group: 'A', phase: 'FASE DE GRUPOS', round: '2ª RODADA', homeScore: 2, awayScore: 2 },
      { id: 3, date: '12/10', time: '16:00', home: 'Time C', away: 'Time A', group: 'A', phase: 'FASE DE GRUPOS', round: '3ª RODADA', homeScore: 0, awayScore: 1 }
    ]

    const tabela = standings(jogos, 'A', equipes)

    // Time A: 2 vitórias = 6 pts, SG +3, 100%
   // Time A: 2 vitórias = 6 pts, SG +3, 100%
    expect(tabela[0]).toMatchObject({ team: 'Time A', p: 6, j: 2, v: 2, e: 0, d: 0, gp: 4, gc: 1, s: 3, percent: 100 })
    // Time C: 1 empate, 1 derrota = 1 pt, SG -1 (fica à frente de Time B pelo saldo de gols)
    expect(tabela[1]).toMatchObject({ team: 'Time C', p: 1, j: 2, v: 0, e: 1, d: 1, gp: 2, gc: 3, s: -1, percent: 17 })
    // Time B: 1 empate, 1 derrota = 1 pt, SG -2
    expect(tabela[2]).toMatchObject({ team: 'Time B', p: 1, j: 2, v: 0, e: 1, d: 1, gp: 3, gc: 5, s: -2, percent: 17 })
  })

  it('RF04 - Ignora partidas com placar nulo no cálculo da classificação', () => {
    const equipes = ['Time A', 'Time B']
    const jogos: Game[] = [
      { id: 1, date: '10/10', time: '16:00', home: 'Time A', away: 'Time B', group: 'A', phase: 'FASE DE GRUPOS', round: '1ª RODADA', homeScore: null, awayScore: null }
    ]

    const tabela = standings(jogos, 'A', equipes)
    expect(tabela[0]).toMatchObject({ team: 'Time A', p: 0, j: 0, percent: 0 })
    expect(tabela[1]).toMatchObject({ team: 'Time B', p: 0, j: 0, percent: 0 })
  })

  it('RF06 e RF09 - Gera confrontos de rodízio na fase de grupos e preserva jogos existentes', () => {
    const grupos = {
      A: ['Alpha', 'Beta', 'Gama', 'Delta']
    }
    const jogoExistente: Game[] = [
      { id: 99, date: '15/10', time: '15:30', home: 'Alpha', away: 'Delta', group: 'A', phase: 'FASE DE GRUPOS', round: '1ª RODADA', homeScore: 2, awayScore: 0 }
    ]

    const gerados = buildGroupStageGames(grupos, jogoExistente)
    const faseGrupos = gerados.filter(g => g.phase === 'FASE DE GRUPOS')

    // 4 equipes todos contra todos em turno único = 6 jogos (3 rodadas x 2 jogos)
    expect(faseGrupos).toHaveLength(6)

    // Verifica se o confronto Alpha x Delta preservou data, horário e placar
    const preservado = faseGrupos.find(g => g.home === 'Alpha' && g.away === 'Delta')
    expect(preservado).toBeDefined()
    expect(preservado?.date).toBe('15/10')
    expect(preservado?.homeScore).toBe(2)
    expect(preservado?.awayScore).toBe(0)
  })

  it('RF12 e RN06 - Resolve referências de classificação e mantém vaga aberta em empate no mata-mata', () => {
    const tabelaGrupos = {
      A: [
        { team: 'Pantanal', p: 9, j: 3, v: 3, e: 0, d: 0, gp: 6, gc: 1, s: 5, percent: 100 },
        { team: 'Vila Nova', p: 4, j: 3, v: 1, e: 1, d: 1, gp: 3, gc: 3, s: 0, percent: 44 }
      ]
    }
    const jogosMataMata: Game[] = [
      { id: 10, date: '20/10', time: '16:00', home: '1º GRUPO A', away: '2º GRUPO A', group: 'MATA-MATA', phase: 'SEMIFINAIS', round: 'SEMIFINAIS', homeScore: 1, awayScore: 1 }
    ]

    // Resolve posição do grupo
    expect(resolveKnockoutTeam('1º GRUPO A', jogosMataMata, tabelaGrupos)).toBe('Pantanal')
    // Em caso de empate no mata-mata, não avança ninguém automaticamente
    expect(resolveKnockoutTeam('VENCEDOR DO JG 10', jogosMataMata, tabelaGrupos)).toBe('VENCEDOR DO JG 10')
  })

  it('RF09 e RF13 - Ordena jogos da fase de grupos antes do mata-mata e calcula cronômetro em execução', () => {
    const desordenados: Game[] = [
      { id: 5, date: '25/10', time: '16:00', home: 'VENCEDOR DO JG 2', away: 'Time X', group: 'MATA-MATA', phase: 'FINAL', round: 'FINAL', homeScore: null, awayScore: null },
      { id: 2, date: '10/10', time: '16:00', home: 'Time A', away: 'Time B', group: 'A', phase: 'FASE DE GRUPOS', round: '1ª RODADA', homeScore: null, awayScore: null }
    ]

    const { games } = orderGames(desordenados)
    expect(games[0].phase).toBe('FASE DE GRUPOS')
    expect(games[0].id).toBe(1)
    expect(games[1].phase).toBe('FINAL')
    expect(games[1].home).toBe('VENCEDOR DO JG 1')

    // Cronômetro: 60s acumulados + 65.000ms decorridos = 02:05
    const relogio = displayClock({ elapsedSeconds: 60, startedAt: 1000, running: true, finished: false }, 66000)
    expect(relogio).toMatchObject({ minutes: 2, seconds: 5, running: true, finished: false })
  })
})