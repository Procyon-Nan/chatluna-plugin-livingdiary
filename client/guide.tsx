import { Button } from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import { PageOutline } from './page-outline.tsx'

const chapters = [
    { key: 'start', topics: ['account', 'configureDiary'] },
    { key: 'diary', topics: ['schedule', 'illustrate', 'read'] },
    { key: 'commands', topics: [] },
    { key: 'interactions', topics: ['interactionConfig', 'comments'] }
] as const

export function Guide({ openSettings }: { openSettings(): void }) {
    const t = useTranslate('livingdiary')
    return (
        <div className="@container w-full">
            <div className="mx-auto grid max-w-5xl gap-y-7 pb-12 pt-3 @3xl:grid-cols-[minmax(0,1fr)_11rem] @3xl:grid-rows-[auto_1fr] @3xl:gap-x-12 @3xl:pt-6">
                <header className="@3xl:col-start-1">
                    <h1 className="text-3xl font-bold tracking-tight">{t('tab.guide')}</h1>
                    <p className="mt-3 max-w-prose leading-7 text-muted-foreground">{t('guide.intro')}</p>
                </header>
                <PageOutline items={chapters.map(({ key }) => ({
                    label: t(`guide.${key}`), target: () => document.getElementById(`livingdiary-guide-${key}`)
                }))} />
                <article className="min-w-0 space-y-9 @3xl:col-start-1">
                    {chapters.map(({ key, topics }) => (
                        <section key={key} className="border-t border-border pt-6">
                            <h2 id={`livingdiary-guide-${key}`} className="scroll-mt-5 text-xl font-semibold tracking-tight">
                                {t(`guide.${key}`)}
                            </h2>
                            {topics.map((topic, index) => (
                                <div key={topic} className="mt-5">
                                    <h3 className="font-semibold">
                                        {key === 'start' && <span className="mr-2 text-muted-foreground">{index + 1}.</span>}
                                        {t(`guide.${topic}.title`)}
                                    </h3>
                                    <p className="mt-1.5 leading-7">{t(`guide.${topic}`)}</p>
                                    {topic === 'account' && <Button variant="outline" className="mt-3" onClick={openSettings}>{t('guide.openSettings')}</Button>}
                                </div>
                            ))}
                            {key === 'diary' && (
                                <aside className="mt-5 rounded-lg bg-muted px-5 py-4">
                                    <h3 className="font-semibold">{t('guide.receipt.title')}</h3>
                                    <p className="mt-1.5 leading-7">{t('guide.receipt')}</p>
                                </aside>
                            )}
                            {key === 'commands' && (
                                <>
                                    <dl className="mt-5 grid gap-x-4 gap-y-2 leading-7 sm:grid-cols-[auto_1fr]">
                                        {(['status', 'feeds', 'publish', 'delete', 'digest'] as const).map(command => (
                                            <div key={command} className="sm:contents">
                                                <dt><code className="rounded bg-muted px-1.5 py-0.5 text-sm">{t(`guide.cmd.${command}`)}</code></dt>
                                                <dd>{t(`guide.use.${command}`)}</dd>
                                            </div>
                                        ))}
                                    </dl>
                                    <p className="mt-5 leading-7">{t('guide.feedTool')}</p>
                                    <p className="mt-2 leading-7">{t('guide.tool')}</p>
                                </>
                            )}
                        </section>
                    ))}
                </article>
            </div>
        </div>
    )
}
