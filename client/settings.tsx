import * as React from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, ButtonLabel, Skeleton } from '@chatluna/ui-kit'
import { SaveIcon, Undo2Icon } from 'lucide-react'
import { toast, useAction, useLive, useLocale, useTranslate } from '@chatluna/ui-client/client'
import { deepEqual, extensionOf, SchemaForm, type ReactFormExtension, useFormValidation } from '@chatluna/ui-schema-form/client'
import type { PluginDocument, RuntimeActions, RuntimeStates } from '@chatluna/runtime-ui'
import { PageOutline } from './page-outline.tsx'
import { ReferencePicker, saveReference } from './images.tsx'
import './settings.css'

declare module '@chatluna/ui-client/client' {
    interface States extends RuntimeStates {}
    interface Actions extends RuntimeActions {}
}

interface Draft {
    base: PluginDocument
    values: PluginDocument['values'] | undefined
    // undefined 沿用已保存的图片，null 移除图片。
    reference: File | null | undefined
}

// 由宿主渲染风格字段，参考图只出现在 LivingDiary 的配置页。
const ReferenceField = React.createContext<React.ReactNode>(null)
const extensions: ReactFormExtension[] = [{
    role: 'textarea',
    component(props) {
        const Field = extensionOf(props.schema, props.value)!.component
        return <>
            <Field {...props} />
            {props.path === 'diaryIllustrationStyle' && React.use(ReferenceField)}
        </>
    }
}]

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
    const validation = useFormValidation()
    const [draft, setDraft] = React.useState<Draft>()
    const [uploading, setUploading] = React.useState(false)
    const base = draft?.base ?? document.data
    const schema = base?.schema ?? runtime.data?.schema
    const [headings, setHeadings] = React.useState<HTMLHeadingElement[]>([])
    const readHeadings = React.useCallback((form: HTMLFieldSetElement | null) => {
        if (form) setHeadings(Array.from(form.querySelectorAll<HTMLHeadingElement>('[data-schema-group] > h3')))
    }, [schema, locale])

    function discard() {
        setDraft(undefined)
        validation.reset()
    }
    function saved() {
        discard()
        toast.success(t('settings.saved'))
    }
    const save = useAction('plugins.save', { onSuccess: saved })
    const error = runtime.error || document.error || runtime.data?.error
    if (error) return <Alert variant="destructive">{error}</Alert>
    if (!runtime.data || !base) return <Skeleton className="h-32 w-full" />
    if (!schema) return <Alert>{t('settings.noSchema')}</Alert>

    const values = draft?.values ?? base.values
    const presetId = String(values.personaPresetId ?? '').trim()
    const busy = uploading || save.pending
    const disabled = !draft || busy
    const change = (next: PluginDocument['values']) => {
        const config = deepEqual(next, base.values) ? undefined : next
        const reference = next.personaPresetId === values.personaPresetId ? draft?.reference : undefined
        setDraft(config || reference !== undefined ? { base, values: config, reference } : undefined)
    }
    async function submit() {
        if (!draft || !validation.attempt()) return
        if (draft.reference !== undefined) {
            setUploading(true)
            const error = await saveReference(presetId, draft.reference).catch(() => 'reference.saveFailed' as const)
            setUploading(false)
            if (error) return toast.error(t(error))
            if (!draft.values) return saved()
            setDraft({ ...draft, reference: undefined })
        }
        void save({ id, config: values, revision: draft.base.revision })
    }
    return (
        <section className="@container w-full">
            {actions && createPortal(<>
                <Button size="sm" variant="outline" disabled={disabled} onClick={discard} title={t('settings.discard')}>
                    <Undo2Icon className="sm:hidden" /><ButtonLabel>{t('settings.discard')}</ButtonLabel>
                </Button>
                <Button size="sm" disabled={disabled || save.offline} onClick={submit} title={t('settings.save')}>
                    <SaveIcon className="sm:hidden" /><ButtonLabel>{t('settings.save')}</ButtonLabel>
                </Button>
            </>, actions)}
            <div className="mx-auto grid max-w-5xl gap-y-6 pb-10 @3xl:grid-cols-[minmax(0,1fr)_11rem] @3xl:gap-x-12">
                <PageOutline items={headings.map(heading => ({ label: heading.textContent, target: () => heading }))} />
                <fieldset ref={readHeadings} disabled={busy} className="ld-settings-form min-w-0 @3xl:col-start-1 @3xl:row-start-1">
                    <ReferenceField.Provider value={presetId
                        ? <ReferencePicker key={presetId} presetId={presetId} draft={draft?.reference}
                            onChange={reference => setDraft({ base, values: draft?.values, reference })} />
                        : <p className="py-2 text-sm text-muted-foreground">{t('reference.choose')}</p>}>
                        <SchemaForm schema={schema} formId={`plugin:${id}`} initial={base.values} extensions={extensions}
                            value={values} validation={validation} onChange={change} />
                    </ReferenceField.Provider>
                </fieldset>
            </div>
        </section>
    )
}
