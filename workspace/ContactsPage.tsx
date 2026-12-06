import { collection, getDocs, limit, onSnapshot, query, where, type Timestamp } from 'firebase/firestore';
import { ContactRound, Download, Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { db } from '../services/firebase';

const stages = [['new', 'New'], ['engaged', 'Engaged'], ['qualified', 'Qualified'], ['won', 'Won'], ['lost', 'Lost']] as const;
type Stage = typeof stages[number][0];
const stageLabel = (stage: Stage) => stages.find(([id]) => id === stage)?.[1] || 'New';

type Contact = {
  id: string;
  name: string;
  handle: string;
  phone: string;
  email: string;
  stage: Stage;
  channels: string[];
  tags: string[];
  lastSeenAt?: Timestamp;
  updatedAt?: Timestamp;
};

// The one form used to add a contact and to edit one. An empty id means a new contact.
type Draft = { id: string; name: string; phone: string; email: string; stage: Stage; tags: string };
type Conversation = { id: string; channel: string; preview: string; updatedAt?: Timestamp };

const problems: Record<string, string> = {
  CONTACT_CONFLICT: 'Another contact already has that phone or email.',
  INVALID_REQUEST: 'Check the phone and email, then try again.',
  FORBIDDEN: 'Your role cannot change contacts.',
  UNAUTHENTICATED: 'Sign in again to continue.',
  RESOURCE_NOT_FOUND: 'This contact no longer exists.',
};

const text = (value: unknown) => typeof value === 'string' ? value : '';
const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const day = (value?: Timestamp) => value?.toDate().toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' }) || '';

export function ContactsPage() {
  const { user, workspace } = useAuth();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState<Stage | 'all'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const canEdit = ['owner', 'admin', 'editor'].includes(workspace?.role || '');
  const canDelete = ['owner', 'admin'].includes(workspace?.role || '');
  const openId = draft?.id || '';

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(collection(db, 'workspaces', workspace.id, 'contacts'), (snapshot) => {
      setContacts(snapshot.docs.map((contact) => {
        const data = contact.data();
        return {
          id: contact.id,
          // A name saved here wins over the name the channel reports.
          name: text(data.customName) || text(data.name) || 'Unnamed contact',
          handle: text(data.handle),
          phone: text(data.phone),
          email: text(data.email),
          stage: stages.some(([id]) => id === data.stage) ? data.stage as Stage : 'new',
          channels: list(data.channels),
          tags: list(data.tags),
          lastSeenAt: data.lastSeenAt as Timestamp | undefined,
          updatedAt: data.updatedAt as Timestamp | undefined,
        };
      }).sort((a, b) => ((b.updatedAt || b.lastSeenAt)?.toMillis() || 0) - ((a.updatedAt || a.lastSeenAt)?.toMillis() || 0)));
      setLoading(false);
      setError('');
    }, (cause) => {
      setError(cause.message);
      setLoading(false);
    });
  }, [workspace]);

  // The open contact's conversations, so the team sees the history without leaving the page.
  useEffect(() => {
    setConversations([]);
    if (!db || !workspace || !openId) return undefined;
    let current = true;
    void getDocs(query(collection(db, 'workspaces', workspace.id, 'conversations'), where('contactId', '==', openId), limit(20))).then((snapshot) => {
      if (current) setConversations(snapshot.docs.map((conversation) => ({
        id: conversation.id,
        channel: text(conversation.data().channel),
        preview: text(conversation.data().preview),
        updatedAt: conversation.data().updatedAt as Timestamp | undefined,
      })).sort((a, b) => (b.updatedAt?.toMillis() || 0) - (a.updatedAt?.toMillis() || 0)));
    }).catch(() => undefined);
    return () => { current = false; };
  }, [workspace, openId]);

  const searched = useMemo(() => {
    const words = search.trim().toLowerCase();
    if (!words) return contacts;
    return contacts.filter((contact) => [contact.name, contact.handle, contact.phone, contact.email, ...contact.channels, ...contact.tags].join(' ').toLowerCase().includes(words));
  }, [contacts, search]);
  const filtered = useMemo(() => stage === 'all' ? searched : searched.filter((contact) => contact.stage === stage), [searched, stage]);

  const open = (contact?: Contact) => {
    setFormError('');
    setDraft(contact
      ? { id: contact.id, name: contact.name === 'Unnamed contact' ? '' : contact.name, phone: contact.phone, email: contact.email, stage: contact.stage, tags: contact.tags.join(', ') }
      : { id: '', name: '', phone: '', email: '', stage: 'new', tags: '' });
  };

  const send = async (method: 'POST' | 'DELETE', body: Record<string, unknown>) => {
    if (!user || !workspace) throw new Error(problems.UNAUTHENTICATED);
    const response = await fetch('/api/orin/v1/contacts', {
      method,
      headers: { Authorization: `Bearer ${await user.getIdToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id, ...body }),
    });
    const payload = await response.json().catch(() => ({})) as { error?: string };
    if (!response.ok) throw new Error(problems[payload.error || ''] || 'That did not save. Try again in a moment.');
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFormError('');
    try {
      await action();
      setDraft(null);
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : 'That did not save. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const tags = draft.tags.split(',').map((tag) => tag.trim()).filter(Boolean);
    void run(() => send('POST', draft.id
      ? { id: draft.id, name: draft.name, phone: draft.phone, email: draft.email, stage: draft.stage, tags }
      // A new contact whose phone or email is already here only fills in what was typed. Blanks never wipe that person's details.
      : {
        ...(draft.name.trim() ? { name: draft.name } : {}),
        ...(draft.phone.trim() ? { phone: draft.phone } : {}),
        ...(draft.email.trim() ? { email: draft.email } : {}),
        ...(draft.stage !== 'new' ? { stage: draft.stage } : {}),
        ...(tags.length ? { addTags: tags } : {}),
      }));
  };

  const remove = () => {
    if (!draft || !window.confirm(`Delete ${draft.name || 'this contact'}? Their conversations stay in the inbox.`)) return;
    void run(() => send('DELETE', { id: draft.id }));
  };

  const exportCsv = () => {
    // Text that a spreadsheet could read as a formula is written as plain text. Phone numbers stay as typed.
    const cell = (value: string) => `"${(/^[=+\-@]/.test(value) && !/^\+?\d+$/.test(value) ? `'${value}` : value).replaceAll('"', '""')}"`;
    const rows = [
      ['Name', 'Phone', 'Email', 'Stage', 'Channels', 'Tags', 'Last seen'],
      ...filtered.map((contact) => [contact.name, contact.phone, contact.email, stageLabel(contact.stage), contact.channels.join('; '), contact.tags.join('; '), contact.lastSeenAt?.toDate().toISOString().slice(0, 10) || '']),
    ];
    const url = URL.createObjectURL(new Blob([`﻿${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
    Object.assign(document.createElement('a'), { href: url, download: `orin-contacts-${new Date().toISOString().slice(0, 10)}.csv` }).click();
    URL.revokeObjectURL(url);
  };

  const field = (name: 'name' | 'phone' | 'email' | 'tags', value: string) => setDraft((current) => current ? { ...current, [name]: value } : current);

  return (
    <div className="workspace-page">
      <header className="workspace-page-heading">
        <div><span>Contacts</span><h1>A continuous customer record.</h1><p>Everyone who wrote in, plus the people you add. Open a contact to update the details, the stage and the tags.</p></div>
        {canEdit && <button type="button" className="workspace-primary-action" onClick={() => open()}><Plus aria-hidden="true" /> Add contact</button>}
      </header>
      {error && <p className="workspace-inline-error" role="alert">{error}</p>}
      {!loading && !contacts.length ? (
        <section className="workspace-empty"><span><ContactRound aria-hidden="true" /></span><h2>Contacts appear with real conversations</h2><p>ORIN AI does not create sample customers or pretend activity is live. You can also add a contact yourself.</p></section>
      ) : (
        <section className="contacts-panel">
          <header>
            <label><Search aria-hidden="true" /><input value={search} onChange={(event) => setSearch(event.currentTarget.value)} placeholder="Search name, phone, email, or tag" /></label>
            <span>{loading ? 'Loading…' : `${filtered.length} contacts`}</span>
            <button type="button" className="workspace-secondary-action" disabled={!filtered.length} onClick={exportCsv}><Download aria-hidden="true" /> Export</button>
          </header>
          <nav className="contacts-stages" aria-label="Filter by stage">
            <button type="button" className={stage === 'all' ? 'is-active' : ''} onClick={() => setStage('all')}>All <b>{searched.length}</b></button>
            {stages.map(([id, label]) => <button type="button" key={id} className={stage === id ? 'is-active' : ''} onClick={() => setStage(id)}>{label} <b>{searched.filter((contact) => contact.stage === id).length}</b></button>)}
          </nav>
          <div className="contacts-table" role="table" aria-label="Workspace contacts">
            <div role="row" className="contacts-table__heading"><span role="columnheader">Contact</span><span role="columnheader">Stage</span><span role="columnheader">Channels</span><span role="columnheader">Tags</span><span role="columnheader">Last seen</span></div>
            {filtered.map((contact) => (
              <article role="row" key={contact.id} tabIndex={0} onClick={() => open(contact)} onKeyDown={(event) => { if (event.key === 'Enter') open(contact); }}>
                <span role="cell"><b>{contact.name.charAt(0).toUpperCase()}</b><span><strong>{contact.name}</strong><small>{[contact.phone, contact.email].filter(Boolean).join(' · ') || contact.handle || 'No phone or email yet'}</small></span></span>
                <span role="cell"><em className={`contacts-stage is-${contact.stage}`}>{stageLabel(contact.stage)}</em></span>
                <span role="cell">{contact.channels.join(', ') || '-'}</span>
                <span role="cell">{contact.tags.length ? contact.tags.map((tag) => <i key={tag}>{tag}</i>) : '-'}</span>
                <span role="cell">{day(contact.lastSeenAt) || '-'}</span>
              </article>
            ))}
            {!loading && !filtered.length && <p className="contacts-none">No contacts match this search and stage.</p>}
          </div>
        </section>
      )}

      {draft && (
        <div className="integration-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setDraft(null); }}>
          <form className="integration-dialog contacts-dialog" role="dialog" aria-modal="true" aria-labelledby="contact-dialog-title" onSubmit={save}>
            <header><div><span>{draft.id ? 'Contact' : 'New contact'}</span><h2 id="contact-dialog-title">{draft.id ? draft.name || 'Unnamed contact' : 'Add contact'}</h2></div><button type="button" aria-label="Close" onClick={() => setDraft(null)}><X aria-hidden="true" /></button></header>
            <fieldset className="integration-dialog__body" disabled={!canEdit || busy}>
              <label><span>Name</span><input value={draft.name} maxLength={160} autoFocus={!draft.id} onChange={(event) => field('name', event.currentTarget.value)} /></label>
              <label><span>Phone</span><input value={draft.phone} inputMode="tel" maxLength={40} placeholder="0917 123 4567" onChange={(event) => field('phone', event.currentTarget.value)} /></label>
              <label><span>Email</span><input value={draft.email} type="email" maxLength={180} onChange={(event) => field('email', event.currentTarget.value)} /></label>
              <label><span>Stage</span><select value={draft.stage} onChange={(event) => { const next = event.currentTarget.value as Stage; setDraft((current) => current ? { ...current, stage: next } : current); }}>{stages.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
              <label className="is-wide"><span>Tags, separated by commas</span><input value={draft.tags} maxLength={600} placeholder="Lead, VIP" onChange={(event) => field('tags', event.currentTarget.value)} /></label>
            </fieldset>
            {draft.id && <section className="contacts-dialog__history">
              <h3>Conversations</h3>
              {conversations.length ? conversations.map((conversation) => <p key={conversation.id}><strong>{conversation.channel || 'Chat'}</strong><span>{conversation.preview || 'No preview'}</span><small>{day(conversation.updatedAt)}</small></p>) : <p className="is-empty">No conversations yet.</p>}
              {conversations.length > 0 && <Link to="/app/inbox">Open the inbox</Link>}
            </section>}
            {formError && <p className="workspace-inline-error" role="alert">{formError}</p>}
            <footer>
              {draft.id && canDelete && <button type="button" className="is-danger" disabled={busy} onClick={remove}><Trash2 aria-hidden="true" /> Delete</button>}
              <button type="button" onClick={() => setDraft(null)}>{canEdit ? 'Cancel' : 'Close'}</button>
              {canEdit && <button type="submit" className="is-primary" disabled={busy || (!draft.name.trim() && !draft.phone.trim() && !draft.email.trim())}>{busy ? 'Saving…' : 'Save'}</button>}
            </footer>
          </form>
        </div>
      )}
    </div>
  );
}
