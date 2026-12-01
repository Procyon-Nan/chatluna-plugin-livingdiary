import * as React from 'react'
import { useConnection, useLive, useTranslate } from '@chatluna/ui-client/client'
import { Alert, Button, EmptyState, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from '@chatluna/ui-kit'
import { Journal } from './journal.tsx'
import { Settings } from './settings.tsx'
import { Guide } from './guide.tsx'

const tabs = ['journal', 'settings', 'guide'] as const
type Tab = (typeof tabs)[number]

export function LivingDiaryPage() {
    const t = useTranslate('livingdiary')
    const connection = useConnection()
    const [tab, setTab] = React.useState<Tab>('journal')
    const [settingsActions, setSettingsActions] = React.useState<HTMLDivElement | null>(null)
    const openSettings = () => setTab('settings')
    const panels = {
        journal: <JournalTab openSettings={openSettings} />,
        settings: <Settings actions={settingsActions} />,
        guide: <Guide openSettings={openSettings} />
    }

    return (
        <Tabs value={tab} onValueChange={value => setTab(value as Tab)} className="h-full min-h-0 min-w-0 gap-0 overflow-y-clip">
            <header className="shrink-0 bg-glass-page px-(--page-gutter) pt-(--page-gutter) pb-3">
                <h1 className="flex min-h-(--control-height) items-center text-xl font-semibold">LivingDiary</h1>
                <div className="mt-4 flex items-center justify-between gap-2">
                    <TabsList activateOnFocus aria-label="LivingDiary" className="min-w-0 justify-start overflow-x-auto">
                        {tabs.map(key => <TabsTrigger key={key} value={key}>{t(`tab.${key}`)}</TabsTrigger>)}
                    </TabsList>
                    {tab === 'settings' && <div ref={setSettingsActions} className="flex shrink-0 gap-2" />}
                </div>
            </header>
            {tabs.map(key => (
                <React.Activity key={key} mode={key === tab ? 'visible' : 'hidden'}>
                    <TabsContent value={key} keepMounted className="ld-page flex min-h-0 min-w-0 flex-col overflow-y-auto px-(--page-gutter) pt-4 pb-(--page-gutter) text-base">
                        {connection.state === 'offline' && key !== 'guide' && <Alert className="mb-4">{t('offline')}</Alert>}
                        {panels[key]}
                    </TabsContent>
                </React.Activity>
            ))}
        </Tabs>
    )
}

function JournalTab({ openSettings }: { openSettings(): void }) {
    const t = useTranslate('livingdiary')
    const presets = useLive('livingdiary.presets')
    const [selection, setSelection] = React.useState<string>()
    if (presets.error) return <Alert variant="destructive">{presets.error}</Alert>
    if (!presets.data) return <Skeleton className="h-32 w-full" />
    const preset = presets.data.find(item => item.id === selection) ?? presets.data[0]
    if (!preset) return <EmptyState title={t('journal.noPreset')} hint={t('journal.noPresetHint')}
        actions={<Button variant="outline" onClick={openSettings}>{t('guide.openSettings')}</Button>} />
    return <Journal key={preset.id} preset={preset} presets={presets.data} onSelect={setSelection} />
}
