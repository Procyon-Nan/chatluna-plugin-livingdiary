import * as React from 'react'
import { Alert, Button, Dialog, DialogContent, DialogTitle, DialogTrigger, Skeleton } from '@chatluna/ui-kit'
import { authFetch, getClientConfig, toast, useTranslate } from '@chatluna/ui-client/client'
import { ImagePlusIcon, Trash2Icon } from 'lucide-react'
import { REFERENCE_MAX_BYTES } from '../src/journal/webui.ts'

function imagePath(kind: 'reference' | 'illustration', id: string) {
    return `/livingdiary/${kind}?id=${encodeURIComponent(id)}`
}

export async function saveReference(presetId: string, file: File | null) {
    const response = await authFetch(imagePath('reference', presetId),
        file ? { method: 'POST', body: file } : { method: 'DELETE' }, getClientConfig().apiBase)
    if (response.ok) return
    const { details } = await response.json()
    if (details === 'format') return 'reference.format'
    if (details === 'size') return 'reference.size'
    return 'reference.saveFailed'
}

async function loadImage(source: string | File | null, signal: AbortSignal) {
    if (typeof source !== 'string') return source
    const response = await authFetch(source, { signal }, getClientConfig().apiBase)
    if (!response.ok) throw new Error(response.statusText)
    return response.status === 204 ? null : response.blob()
}

function useImage(source: string | File | null) {
    const [image, setImage] = React.useState<{ url?: string; failed?: boolean }>()
    React.useEffect(() => {
        const controller = new AbortController()
        let url: string | undefined
        setImage(undefined)
        loadImage(source, controller.signal).then(blob => {
            if (controller.signal.aborted) return
            if (blob) url = URL.createObjectURL(blob)
            setImage(url ? { url } : {})
        }, () => {
            if (!controller.signal.aborted) setImage({ failed: true })
        })
        return () => {
            controller.abort()
            if (url) URL.revokeObjectURL(url)
        }
    }, [source])
    return image
}

export function ReferencePicker({ presetId, draft, onChange }: {
    presetId: string
    draft: File | null | undefined
    onChange(file: File | null): void
}) {
    const t = useTranslate('livingdiary')
    const input = React.useRef<HTMLInputElement>(null)
    const image = useImage(draft === undefined ? imagePath('reference', presetId) : draft)
    function select(file: File) {
        if (file.size > REFERENCE_MAX_BYTES) return toast.error(t('reference.size'))
        onChange(file)
    }
    return <div className="flex flex-wrap items-center gap-4 py-3">
        <div className="ld-portrait">
            {!image && <Skeleton className="size-full" />}
            {image?.url && <img src={image.url} alt={t('reference.title')} />}
            {image && !image.url && <ImagePlusIcon className="size-5" aria-hidden />}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
            <h4 className="text-sm font-medium">{t('reference.title')}</h4>
            <p className="text-sm text-muted-foreground">{t('reference.hint')}</p>
            {image?.failed && <Alert variant="destructive">{t('reference.loadFailed')}</Alert>}
            <input ref={input} hidden type="file" accept="image/png,image/jpeg,image/webp" aria-label={t('reference.title')}
                onChange={event => {
                    const file = event.target.files?.[0]
                    if (file) select(file)
                    event.target.value = ''
                }} />
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => input.current!.click()}>
                    <ImagePlusIcon />{t(image?.url ? 'reference.replace' : 'reference.upload')}
                </Button>
                {image?.url && <Button type="button" size="sm" variant="ghost" onClick={() => onChange(null)}>
                    <Trash2Icon />{t('reference.remove')}
                </Button>}
                {draft !== undefined && <span className="text-xs text-muted-foreground">{t('reference.pending')}</span>}
            </div>
        </div>
    </div>
}

export function Illustration({ id }: { id: string }) {
    const t = useTranslate('livingdiary')
    const image = useImage(imagePath('illustration', id))
    if (!image) return <Skeleton className="mx-auto mt-5 h-40 w-4/5" />
    if (!image.url) return <p className="text-sm">{t('journal.imageFailed')}</p>
    return <Dialog>
        <DialogTrigger className="ld-photo" aria-label={t('journal.zoom')}>
            <img src={image.url} alt={t('journal.illustration')} />
        </DialogTrigger>
        <DialogContent className="w-max gap-0 p-2 sm:max-w-[calc(100vw-2rem)] [&_[data-slot=dialog-close]]:bg-popover"
            onKeyDown={event => event.stopPropagation()} onTouchStart={event => event.stopPropagation()}>
            <DialogTitle className="sr-only">{t('journal.illustration')}</DialogTitle>
            <img className="max-h-[calc(100dvh-3rem)] max-w-[calc(100vw-3rem)] rounded object-contain"
                src={image.url} alt={t('journal.illustration')} />
        </DialogContent>
    </Dialog>
}
