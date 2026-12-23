'use client'

import { useRef, useState } from 'react'

export type HistoryAccess = { id: string; token: string }
type Row = { id: string; mine: boolean; text: string; createdAt: string }

export default function ChatHistory({ access }: { access: HistoryAccess }) {
    const modal = useRef<HTMLDialogElement>(null)
    const [rows, setRows] = useState<Row[]>([])
    const [cursor, setCursor] = useState<string | null>(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState('')

    async function load(before?: string) {
        setLoading(true)
        setError('')
        if (!before) {
            setRows([])
            setCursor(null)
        }
        try {
            const url = '/api/history/' + access.id + (before ? '?before=' + encodeURIComponent(before) : '')
            const response = await fetch(url, {
                headers: { Authorization: 'Bearer ' + access.token },
                cache: 'no-store'
            })
            if (!response.ok) {
                setError(response.status === 401 || response.status === 403
                    ? 'The history link has expired.' : 'History is unavailable. Try again later.')
                return
            }
            const page: { messages: Row[]; next: string | null } = await response.json()
            setRows(previous => [...page.messages.reverse(), ...previous])
            setCursor(page.next)
        } catch {
            setError('Could not load history. Check your connection.')
        } finally {
            setLoading(false)
        }
    }

    return <>
        <button className="ml-3 text-blue-700 underline" disabled={loading} onClick={() => {
            modal.current?.showModal()
            void load()
        }}>Saved text</button>
        <dialog ref={modal} aria-labelledby="history-title" className="w-96 max-w-full rounded-lg p-5 backdrop:bg-black/40">
            <div className="flex justify-between items-center mb-3">
                <h2 className="font-bold text-base" id="history-title">Saved conversation</h2>
                <button className="text-blue-700 underline" onClick={() => modal.current?.close()}>Close</button>
            </div>
            <p className="mb-3">Text only. Access expires one hour after matching.</p>
            {cursor && <button className="text-blue-700 underline" disabled={loading}
                onClick={() => void load(cursor)}>Load older messages</button>}
            <p role="status">{loading ? 'Loading…' : error || (!rows.length && 'No saved text yet.')}</p>
            <ol className="max-h-[50vh] overflow-auto">
                {rows.map(row => <li key={row.id} className="py-2 border-b break-words">
                    <strong>{row.mine ? 'You' : 'Stranger'}</strong>{' '}
                    <time className="text-gray-500 text-xs" dateTime={row.createdAt}>
                        {new Date(row.createdAt).toLocaleTimeString()}
                    </time>
                    <div>{row.text}</div>
                </li>)}
            </ol>
        </dialog>
    </>
}
