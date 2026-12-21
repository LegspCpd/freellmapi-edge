import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { CardSkeleton } from '@/components/ui/skeleton'
import { usePremium } from '@/hooks/use-premium'
import { useI18n } from '@/i18n'

function fmtWhen(ms: number | null): string | null {
  if (!ms) return null
  return new Date(ms).toLocaleString()
}

/**
 * Catalog feed + entitlement.
 *
 * This build has no paid tier: the API reports a permanent lifetime
 * entitlement (see cloud-functions/lib/handler.js, `unlockedPremium`), so the
 * page shows the feed state and an "unlocked" card, and there is no license
 * key form, no billing portal and no upgrade prompt anywhere in the app.
 */
export default function PremiumPage() {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const { data, isLoading } = usePremium()

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['premium'] })
    // A sync may have changed every model list (chat, embeddings, media,
    // search) and quirks, not just ['models'].
    for (const queryKey of [['models'], ['fallback'], ['embeddings'], ['media'], ['search-engines'], ['search-status']]) {
      queryClient.invalidateQueries({ queryKey })
    }
  }

  const syncNow = useMutation({
    mutationFn: () => apiFetch('/api/premium/sync', { method: 'POST' }),
    onSuccess: invalidate,
  })

  if (isLoading || !data) {
    return (
      <div>
        <PageHeader title={t('premium.title')} description={t('premium.description')} />
        <div className="space-y-6">
          <CardSkeleton />
          <CardSkeleton />
        </div>
      </div>
    )
  }

  const { catalog } = data
  const live = catalog.appliedTier === 'live'
  return (
    <div>
      <PageHeader
        title={t('premium.title')}
        description={t('premium.description')}
        actions={
          <Button variant="outline" size="sm" onClick={() => syncNow.mutate()} disabled={syncNow.isPending}>
            <RefreshCw className={syncNow.isPending ? 'animate-spin' : ''} />
            {syncNow.isPending ? t('premium.syncing') : t('premium.checkForUpdates')}
          </Button>
        }
      />

      <div className="space-y-8">
        {/* Catalog feed state */}
        <section>
          <h2 className="text-sm font-medium mb-3">{t('premium.catalogFeed')}</h2>
          <div className="rounded-3xl border bg-card p-5">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <div className="flex items-center gap-2">
                <span className={`inline-block size-2 rounded-full ${live ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`} />
                <span className="text-sm font-medium">{live ? t('premium.liveFeed') : t('premium.monthlySnapshot')}</span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  {catalog.appliedVersion ?? t('premium.bundled')}
                </Badge>
              </div>
              <span className="text-xs text-muted-foreground">{t('premium.lastChecked', { when: fmtWhen(catalog.lastSyncMs) ?? t('common.never') })}</span>
            </div>
            <p className="text-xs text-muted-foreground mt-3">
              {live
                ? t('premium.liveDescription')
                : t('premium.snapshotDescription')}
            </p>
            {catalog.lastError && (
              <p className="text-destructive text-xs mt-2">{t('premium.lastSyncProblem', { error: catalog.lastError })}</p>
            )}
          </div>
        </section>

        {/* Entitlement: this deployment has no paid tier */}
        <section>
          <h2 className="text-sm font-medium mb-3">{t('premium.license')}</h2>
          <div className="rounded-3xl border bg-card p-5 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <Badge className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-transparent">
                {t('premium.planLifetime')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('premium.lifetimeNote')}</p>
          </div>
        </section>
      </div>
    </div>
  )
}
