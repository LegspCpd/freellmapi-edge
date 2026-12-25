// @vitest-environment jsdom
//
// The EdgeOne port's Premium page has no paid offer: the deployment is fully
// unlocked (the gateway answers /api/premium with a lifetime entitlement) and
// the only thing left is activating a licence key the operator already owns.
// Upstream's offers-based suite is replaced by these two checks.

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import PremiumPage from './PremiumPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
const api = vi.mocked(apiFetch)

let root: Root
let container: HTMLDivElement

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => { api.mockReset(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

const unlocked = {
  hasKey: false,
  maskedKey: null,
  license: { valid: true, plan: 'lifetime', status: 'active', expiresAt: null, checkedAtMs: 0 },
  siteUrl: '',
  catalog: { baseUrl: '', appliedVersion: '2026.12.24', appliedTier: 'monthly', lastSyncMs: null, lastError: null },
}

const licensed = {
  ...unlocked,
  hasKey: true,
  maskedKey: 'fla_abcd…1234',
  license: { valid: true, plan: 'annual', status: 'active', expiresAt: '2027-12-01T00:00:00.000Z', checkedAtMs: 0 },
}

async function mount(status: object) {
  api.mockImplementation(((path: string) => {
    if (path === '/api/premium') return Promise.resolve(status)
    return Promise.resolve({ ok: true })
  }) as never)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}><I18nProvider initialLocale="en"><PremiumPage /></I18nProvider></QueryClientProvider>,
  ))
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

it('shows no paid offer and no pricing link on an unlocked install', async () => {
  await mount(unlocked)
  expect(container.querySelector('section[aria-labelledby="premium-offer"]')).toBeNull()
  const links = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
  expect(links.some((href) => /pricing|manage\.html/i.test(href))).toBe(false)
  // The licence-key form is still there — it is how an owned key reaches the
  // upstream license service.
  expect(container.querySelector('form')).not.toBeNull()
})

it('shows the active licence instead of the form once a key is in place', async () => {
  await mount(licensed)
  expect(container.querySelector('form')).toBeNull()
  expect(container.textContent).toContain('fla_abcd…1234')
})
