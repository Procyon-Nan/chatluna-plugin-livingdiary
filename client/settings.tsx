import * as React from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, ButtonLabel, Skeleton } from '@chatluna/ui-kit'
import { SaveIcon, Undo2Icon } from 'lucide-react'
import { toast, useAction, useLive, useLocale, useTranslate } from '@chatluna/ui-client/client'
import { deepEqual, SchemaForm, useFormValidation } from '@chatluna/ui-schema-form/client'
import type {} from '@chatluna/runtime-webui'

export function Settings({ actions }: { actions: HTMLDivElement | null }) {
    const t = useTranslate('livingdiary')
    const entry = useLive('livingdiary.settingsEntry')
    if (entry.error) return <Alert variant="destructive">{entry.error}</Alert>
    if (entry.data) return <InstanceForm key={entry.data.id} id={entry.data.id} actions={actions} />
    if (entry.status === 'ready') return <Alert>{t('settings.noEntry')}</Alert>
    return <Skeleton className="h-32 w-full" />
}

function InstanceForm({ id, actions }: { id: string; actions: HTMLDivElement | null }) {
    const t = useTranslate('livingdiary')
    const { active: locale } = useLocale()
    const runtime = useLive('plugins.runtime', { id, locale })
    const document = useLive('plugins.document', { id })
    type PluginDocument = NonNullable<typeof document.data>
    const validation = useFormValidation()
    const [draft, setDraft] = React.useState<{ base: PluginDocument; values: PluginDocument['values'] }>()

    function discard() {
        setDraft(undefined)
        validation.reset()
    }
    const save = useAction('plugins.save', {
        onSuccess: () => {
            discard()
            toast.success(t('settings.saved'))
        }
    })
    const error = runtime.error || document.error || runtime.data?.error
    if (error) return <Alert variant="destructive">{error}</Alert>
    if (!runtime.data || !document.data) return <Skeleton className="h-32 w-full" />
    if (!runtime.data.schema) return <Alert>{t('settings.noSchema')}</Alert>

    const base = draft?.base ?? document.data
    function change(values: PluginDocument['values']) {
        setDraft(deepEqual(values, base.values) ? undefined : { base, values })
    }
    function submit() {
        if (draft && validation.attempt()) void save({ id, config: draft.values, revision: draft.base.revision })
    }
    return (
        <>
            {actions && createPortal(<>
                <Button size="sm" variant="outline" disabled={!draft || save.pending} onClick={discard} title={t('settings.discard')}>
                    <Undo2Icon className="sm:hidden" /><ButtonLabel>{t('settings.discard')}</ButtonLabel>
                </Button>
                <Button size="sm" disabled={!draft || save.pending || save.offline} onClick={submit} title={t('settings.save')}>
                    <SaveIcon className="sm:hidden" /><ButtonLabel>{t('settings.save')}</ButtonLabel>
                </Button>
            </>, actions)}
            <fieldset disabled={save.pending} className="mx-auto w-full min-w-0 max-w-3xl">
                <SchemaForm schema={runtime.data.schema} formId={`plugin:${id}`} initial={base.values}
                    value={draft?.values ?? base.values} credentials={base.credentials} validation={validation} onChange={change} />
            </fieldset>
        </>
    )
}
