import { DirType } from '@shared/constants'
import { isPersonalOrgLike } from '@shared/org-slugs'
import type { StorageObject } from '@shared/types'
import { useQuery } from '@tanstack/react-query'
import { type LinkProps, useNavigate } from '@tanstack/react-router'
import { Settings, Users } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoadErrorAlert } from '@/components/errors/load-error-alert'
import { FileIcon } from '@/components/files/file-icon'
import { useSwitchWorkspace } from '@/components/team/use-switch-workspace'
import { CommandDialog, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { useSiteConfig } from '@/hooks/use-site-config'
import { listObjectsByPath } from '@/lib/api'
import { useActiveOrganization, useListOrganizations } from '@/lib/auth-client'

const FILE_RESULT_LIMIT = 20
const SEARCH_DELAY_MS = 200

type SettingsPage = { key: string; label: string; section: string; link: LinkProps }

// Case-insensitive substring match, the same rule the file listing's `search` uses.
export function matchesQuery(text: string, query: string): boolean {
  return text.toLocaleLowerCase().includes(query.toLocaleLowerCase())
}

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return debounced
}

function useSettingsPages(): SettingsPage[] {
  const { t } = useTranslation()
  const { data: siteConfig } = useSiteConfig()
  const { data: activeOrg } = useActiveOrganization()
  const { data: orgs } = useListOrganizations()
  const personalOrg = orgs?.find(isPersonalOrgLike)
  const workspace = activeOrg ?? personalOrg
  const account = t('settings.title')
  const accountPage = (key: string, label: string, to: LinkProps['to']): SettingsPage => ({
    key,
    label,
    section: account,
    link: { to },
  })
  const pages = [
    accountPage('profile', t('settings.tabProfile'), '/settings/profile'),
    accountPage('password', t('settings.tabPassword'), '/settings/password'),
    ...(siteConfig?.services.webdav.enabled === false
      ? []
      : [accountPage('webdav', t('settings.tabWebDav'), '/settings/webdav')]),
    accountPage('api-keys', t('settings.tabApiKeys'), '/settings/api-keys'),
    accountPage('oauth-apps', t('settings.tabOAuthApps'), '/settings/oauth-apps'),
  ]
  if (!workspace) return pages
  const teamId = workspace.id
  const isPersonal = isPersonalOrgLike(workspace)
  const section = `${t('org.workspaceSettings')} · ${isPersonal ? workspace.name || t('org.mySpace') : workspace.name}`
  const teamPage = (key: string, label: string, to: LinkProps['to']): SettingsPage => ({
    key: `workspace-${key}`,
    label,
    section,
    link: { to, params: { teamId } } as LinkProps,
  })
  return [
    ...pages,
    teamPage('settings', t('teams.tabSettings'), '/teams/$teamId/settings'),
    ...(isPersonal ? [] : [teamPage('members', t('teams.tabMembers'), '/teams/$teamId/members')]),
    teamPage('ihost', t('settings.tabImageHosting'), '/teams/$teamId/ihost'),
    teamPage('stremthru', t('teams.tabStremThru'), '/teams/$teamId/stremthru'),
    teamPage('billing', t('teams.tabBilling'), '/teams/$teamId/billing'),
    teamPage('activity', t('teams.tabActivity'), '/teams/$teamId/activity'),
  ]
}

function folderLabel(item: StorageObject, rootName: string): string {
  return [rootName, ...item.parent.split('/').filter(Boolean)].join(' / ')
}

export function GlobalSearchDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const switchWorkspace = useSwitchWorkspace()
  const [input, setInput] = useState('')
  const query = input.trim()
  const fileQuery = useDebouncedValue(query, SEARCH_DELAY_MS)
  const { data: orgs } = useListOrganizations()
  const settingsPages = useSettingsPages()

  useEffect(() => {
    if (!open) setInput('')
  }, [open])

  const files = useQuery({
    queryKey: ['objects', 'active', 'search', fileQuery],
    queryFn: () => listObjectsByPath('', undefined, FILE_RESULT_LIMIT, { search: fileQuery }),
    enabled: open && fileQuery !== '',
  })

  const teams = query ? (orgs ?? []).filter((org) => !isPersonalOrgLike(org) && matchesQuery(org.name, query)) : []
  const pages = query ? settingsPages.filter((page) => matchesQuery(`${page.section} ${page.label}`, query)) : []
  const fileItems = query && fileQuery === query ? (files.data?.items ?? []) : []
  const filesSettled = fileQuery === query && !files.isFetching
  const filesFailed = filesSettled && files.isError
  const nothingFound =
    query !== '' && filesSettled && !filesFailed && !fileItems.length && !teams.length && !pages.length

  // Results arrive in two steps (names known here, files from the server), so the
  // highlight moves back to the first result whenever the list changes; otherwise
  // Enter would open whatever happened to render first.
  const resultValues = [
    ...fileItems.map((entry) => `file:${entry.id}`),
    ...teams.map((org) => `team:${org.id}`),
    ...pages.map((page) => `settings:${page.key}`),
  ]
  const resultKey = resultValues.join('|')
  const [highlighted, setHighlighted] = useState('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: resultKey stands for resultValues
  useEffect(() => {
    setHighlighted(resultValues[0] ?? '')
  }, [resultKey])

  // Choosing a result leads somewhere else, so focus is not sent back to the
  // header bar, where it would pull focus out of a preview opening for the result.
  const choseResult = useRef(false)
  function close() {
    choseResult.current = true
    onOpenChange(false)
  }

  function openFile(item: StorageObject) {
    close()
    void navigate({ to: '/files', search: { path: item.parent || undefined, select: item.id } })
  }

  async function openTeam(teamId: string) {
    close()
    if (await switchWorkspace(teamId)) void navigate({ to: '/files' })
  }

  function openPage(page: SettingsPage) {
    close()
    void navigate(page.link)
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('search.title')}
      description={t('search.description')}
      className="top-[12vh] translate-y-0 sm:max-w-xl"
      onCloseAutoFocus={(event) => {
        if (choseResult.current) event.preventDefault()
        choseResult.current = false
      }}
      commandProps={{ shouldFilter: false, loop: true, value: highlighted, onValueChange: setHighlighted }}
    >
      <CommandInput
        value={input}
        onValueChange={setInput}
        placeholder={t('common.globalSearchPlaceholder')}
        aria-label={t('search.title')}
      />
      <CommandList className="max-h-[min(60vh,420px)]">
        {query === '' && <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t('search.hint')}</p>}
        {query !== '' && !filesSettled && !fileItems.length && (
          <p className="px-4 py-3 text-sm text-muted-foreground">{t('common.loading')}</p>
        )}
        {filesFailed && (
          <div className="p-2">
            <LoadErrorAlert error={files.error} onRetry={() => files.refetch()} retrying={files.isFetching} />
          </div>
        )}
        {nothingFound && (
          <div className="px-4 py-6 text-center">
            <p className="text-sm font-medium">{t('search.noResults', { query })}</p>
            <p className="mt-1 text-sm text-muted-foreground">{t('search.noResultsHint')}</p>
          </div>
        )}
        {fileItems.length > 0 && (
          <CommandGroup heading={t('search.groupFiles')}>
            {fileItems.map((item) => (
              <CommandItem
                key={item.id}
                value={`file:${item.id}`}
                onSelect={() => openFile(item)}
                data-testid="global-search-file"
              >
                <FileIcon item={item} />
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
                  {folderLabel(item, t('files.title'))}
                </span>
                <span className="sr-only">
                  {item.dirtype === DirType.FILE ? t('search.kindFile') : t('search.kindFolder')}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {teams.length > 0 && (
          <CommandGroup heading={t('search.groupTeams')}>
            {teams.map((org) => (
              <CommandItem key={org.id} value={`team:${org.id}`} onSelect={() => void openTeam(org.id)}>
                <Users />
                <span className="min-w-0 flex-1 truncate">{org.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {pages.length > 0 && (
          <CommandGroup heading={t('search.groupSettings')}>
            {pages.map((page) => (
              <CommandItem key={page.key} value={`settings:${page.key}`} onSelect={() => openPage(page)}>
                <Settings />
                <span className="min-w-0 flex-1 truncate">{page.label}</span>
                <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">{page.section}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
      </CommandList>
    </CommandDialog>
  )
}
