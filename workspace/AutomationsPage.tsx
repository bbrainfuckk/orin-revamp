import { addDoc, collection, deleteDoc, doc, limit, onSnapshot, orderBy, query, serverTimestamp, updateDoc, type Timestamp } from 'firebase/firestore';
import { Check, CheckCircle2, Clock3, ExternalLink, Plus, RefreshCw, Workflow, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { db } from '../services/firebase';

type StepConfig = { tag?: string; taskTitle?: string; delayMinutes?: number; memberId?: string; memberName?: string; notificationTitle?: string; check?: string; value?: string; stage?: string; message?: string };
type Step = { kind: string; config: StepConfig };
type Automation = {
  id: string;
  name: string;
  trigger: string;
  keywords: string[];
  steps: Step[];
  status: 'draft' | 'active' | 'paused';
  updatedAt?: Timestamp;
};
type StepResult = { kind: string; status: string; detail: string };
type AutomationRun = {
  id: string;
  eventType: string;
  destination: string;
  automationId: string;
  automationIds: string[];
  automationName: string;
  action: string;
  status: 'processing' | 'waiting' | 'succeeded' | 'failed';
  responseStatus: number;
  error: string;
  contactName: string;
  steps: StepResult[];
  occurredAt?: Timestamp;
  updatedAt?: Timestamp;
};
type FollowUpTask = {
  id: string;
  title: string;
  status: 'open' | 'completed';
  contactName: string;
  channel: string;
  conversationId: string;
  dueAt?: Timestamp;
  updatedAt?: Timestamp;
};
type TeamMember = { id: string; name: string; email: string; role: string };
type N8nWorkflow = { id: string; name: string; active: boolean; nodeCount: number; updatedAt: string };

const keywordTrigger = 'Customer message contains';
const triggerOptions = ['New conversation', 'Lead captured', 'Human escalation', 'Conversation resolved', 'Order or booking attributed', keywordTrigger];
const stepOptions = [
  { name: 'Send to n8n', detail: 'Deliver a signed event to your verified n8n Cloud workflow.' },
  { name: 'Add a contact tag', detail: 'Existing tags are kept. A tag the contact already has is ignored.' },
  { name: 'Create a follow-up task', detail: 'Put a due task in your team queue.' },
  { name: 'Notify a team member', detail: 'Create a private in-app alert for one teammate.' },
  { name: 'Call a verified webhook', detail: 'Send a signed event to your verified HTTPS endpoint.' },
  { name: 'Wait', detail: 'The run pauses here, then carries on with the next step by itself.' },
  { name: 'Only continue if', detail: 'When this is not true, the steps after it are skipped.' },
  { name: 'Set contact stage', detail: 'Move the contact to a lead stage.' },
  { name: 'Send a message to the customer', detail: 'Text only, on the channel the conversation is on, while replies are still allowed: 24 hours on Messenger, Instagram and WhatsApp, 2 hours on website chat.' },
];
const stageOptions = ['new', 'engaged', 'qualified', 'won', 'lost'];
const channelOptions = ['Website', 'Messenger', 'Instagram', 'WhatsApp', 'Facebook Lead', 'Shopee', 'Lazada', 'Shopify'];
const checkOptions = [
  { value: 'tag', label: 'the contact has the tag' },
  { value: 'stage', label: 'the contact is in the stage' },
  { value: 'channel', label: 'the channel is' },
];
const followUpOptions = [
  { value: 15, label: '15 minutes later' },
  { value: 60, label: '1 hour later' },
  { value: 240, label: '4 hours later' },
  { value: 1_440, label: '1 day later' },
  { value: 4_320, label: '3 days later' },
  { value: 10_080, label: '7 days later' },
];

const eventLabels: Record<string, string> = {
  'conversation.started': 'New conversation',
  'lead.captured': 'Lead captured',
  'conversation.escalated': 'Human escalation',
  'conversation.resolved': 'Conversation resolved',
  'value.attributed': 'Order or booking attributed',
  'message.received': 'Customer message',
};

const destinationLabels: Record<string, string> = {
  contact: 'Customer tag',
  'follow-up tasks': 'Follow-up task',
  'team notification': 'Team alert',
  n8n: 'n8n Cloud',
  'verified webhook': 'Verified webhook',
};

const runStatusLabels = { processing: 'Running', waiting: 'Waiting', succeeded: 'Completed', failed: 'Needs attention' } as const;
const stepStatusLabels: Record<string, string> = { done: 'Done', skipped: 'Skipped', waiting: 'Waiting', failed: 'Failed' };
const shortTime = (value: Date | undefined) => value?.toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) || 'Just now';
const delayLabel = (minutes: number | undefined) => followUpOptions.find((option) => option.value === minutes)?.label.replace(' later', '') || '';

function requestId() {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `automation_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function defaultConfig(kind: string, memberId: string): StepConfig {
  if (kind === 'Create a follow-up task') return { taskTitle: 'Follow up with this customer', delayMinutes: 60 };
  if (kind === 'Notify a team member') return { memberId, notificationTitle: 'Customer needs attention' };
  if (kind === 'Wait') return { delayMinutes: 60 };
  if (kind === 'Only continue if') return { check: 'tag', value: '' };
  if (kind === 'Set contact stage') return { stage: 'qualified' };
  return {};
}

// What is saved for a step: only the fields its kind uses, trimmed to the lengths the server accepts.
function savedConfig({ kind, config }: Step, members: TeamMember[]): StepConfig {
  if (kind === 'Add a contact tag') return { tag: (config.tag || '').trim().replace(/\s+/g, ' ').slice(0, 32) };
  if (kind === 'Create a follow-up task') return { taskTitle: (config.taskTitle || '').trim().slice(0, 120), delayMinutes: config.delayMinutes };
  if (kind === 'Notify a team member') return { memberId: config.memberId, memberName: members.find((member) => member.id === config.memberId)?.name || 'Team member', notificationTitle: (config.notificationTitle || '').trim().replace(/\s+/g, ' ').slice(0, 100) };
  if (kind === 'Wait') return { delayMinutes: config.delayMinutes };
  if (kind === 'Only continue if') return { check: config.check, value: (config.value || '').trim().slice(0, 80) };
  if (kind === 'Set contact stage') return { stage: config.stage };
  if (kind === 'Send a message to the customer') return { message: (config.message || '').trim().slice(0, 1_000) };
  return {};
}

function stepReady({ kind, config }: Step, members: TeamMember[]) {
  if (kind === 'Send to n8n' || kind === 'Call a verified webhook') return true;
  if (kind === 'Add a contact tag') return Boolean(config.tag?.trim());
  if (kind === 'Create a follow-up task') return Boolean(config.taskTitle?.trim() && delayLabel(config.delayMinutes));
  if (kind === 'Notify a team member') return Boolean(config.notificationTitle?.trim() && members.some((member) => member.id === config.memberId));
  if (kind === 'Wait') return Boolean(delayLabel(config.delayMinutes));
  if (kind === 'Only continue if') return Boolean(config.value?.trim() && checkOptions.some((option) => option.value === config.check));
  if (kind === 'Set contact stage') return stageOptions.includes(config.stage || '');
  if (kind === 'Send a message to the customer') return Boolean(config.message?.trim());
  return false;
}

function stepSummary({ kind, config }: Step) {
  if (kind === 'Add a contact tag') return `Add the tag ${config.tag || '(not set)'}`;
  if (kind === 'Create a follow-up task') return `Create a task: ${config.taskTitle || '(not set)'}, due ${delayLabel(config.delayMinutes) || '(not set)'} later`;
  if (kind === 'Notify a team member') return `Notify ${config.memberName || 'a team member'}: ${config.notificationTitle || '(not set)'}`;
  if (kind === 'Wait') return `Wait ${delayLabel(config.delayMinutes) || '(not set)'}`;
  if (kind === 'Only continue if') return `Only continue if ${checkOptions.find((option) => option.value === config.check)?.label || '(not set)'} ${config.value || ''}`;
  if (kind === 'Set contact stage') return `Set the contact stage to ${config.stage || '(not set)'}`;
  if (kind === 'Send a message to the customer') return `Send the customer: ${config.message || '(not set)'}`;
  return kind || 'Step not set';
}

function stepResultText(result: StepResult) {
  const detail = result.status === 'waiting' ? `until ${shortTime(new Date(result.detail))}` : result.detail;
  return `${stepStatusLabels[result.status] || result.status}${detail ? `${result.status === 'waiting' ? ' ' : '. '}${detail}` : ''}`;
}

export function AutomationsPage() {
  const { user, workspace } = useAuth();
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [tasks, setTasks] = useState<FollowUpTask[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState('');
  const [keywords, setKeywords] = useState('');
  const [steps, setSteps] = useState<Step[]>([{ kind: '', config: {} }]);
  const [saving, setSaving] = useState(false);
  const [changingId, setChangingId] = useState('');
  const [changingTaskId, setChangingTaskId] = useState('');
  const [n8nReady, setN8nReady] = useState(false);
  const [n8nAdvancedReady, setN8nAdvancedReady] = useState(false);
  const [n8nWorkflows, setN8nWorkflows] = useState<N8nWorkflow[]>([]);
  const [n8nEditorUrl, setN8nEditorUrl] = useState('');
  const [n8nSyncState, setN8nSyncState] = useState<'idle' | 'syncing' | 'ready' | 'error'>('idle');
  const [n8nSyncError, setN8nSyncError] = useState('');
  const [webhookReady, setWebhookReady] = useState(false);
  const [error, setError] = useState('');
  const canEdit = workspace?.role !== 'viewer';

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(collection(db, 'workspaces', workspace.id, 'automations'), (snapshot) => {
      setAutomations(snapshot.docs.map((automation) => {
        const data = automation.data();
        // An automation saved before steps existed has one action: it is shown as a list of one step.
        const saved: unknown[] = Array.isArray(data.steps) ? data.steps : [{ kind: data.action, config: data.actionConfig }];
        return {
          id: automation.id,
          name: typeof data.name === 'string' ? data.name : 'Untitled automation',
          trigger: typeof data.trigger === 'string' ? data.trigger : '',
          keywords: Array.isArray(data.keywords) ? data.keywords.filter((keyword: unknown): keyword is string => typeof keyword === 'string') : [],
          steps: saved.map((step) => {
            const value = (step && typeof step === 'object' ? step : {}) as { kind?: unknown; config?: unknown };
            return { kind: typeof value.kind === 'string' ? value.kind : '', config: (value.config && typeof value.config === 'object' ? value.config : {}) as StepConfig };
          }),
          status: ['draft', 'active', 'paused'].includes(data.status) ? data.status : 'draft',
          updatedAt: data.updatedAt as Timestamp | undefined,
        };
      }).sort((a, b) => (b.updatedAt?.toMillis() || 0) - (a.updatedAt?.toMillis() || 0)));
      setError('');
    }, (cause) => setError(cause.message));
  }, [workspace]);

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(doc(db, 'workspaces', workspace.id, 'connections', 'webhook'), (snapshot) => {
      const data = snapshot.data();
      setWebhookReady(Boolean(snapshot.exists() && data?.status === 'connected' && data?.health === 'healthy'));
    }, () => setWebhookReady(false));
  }, [workspace]);

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(collection(db, 'workspaces', workspace.id, 'members'), (snapshot) => {
      const nextMembers = snapshot.docs.map((member) => ({
        id: member.id,
        name: typeof member.data().displayName === 'string' && member.data().displayName ? member.data().displayName : member.data().role === 'owner' ? 'Workspace owner' : 'Team member',
        email: typeof member.data().email === 'string' ? member.data().email : '',
        role: typeof member.data().role === 'string' ? member.data().role : 'member',
      })).sort((left, right) => left.name.localeCompare(right.name));
      setMembers(nextMembers);
    }, () => setMembers([]));
  }, [workspace]);

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(query(collection(db, 'workspaces', workspace.id, 'automationRuns'), orderBy('updatedAt', 'desc'), limit(40)), (snapshot) => {
      setRuns(snapshot.docs.map((run) => ({
        id: run.id,
        eventType: typeof run.data().eventType === 'string' ? run.data().eventType : 'event',
        destination: typeof run.data().destination === 'string' ? run.data().destination : 'destination',
        automationId: typeof run.data().automationId === 'string' ? run.data().automationId : '',
        automationIds: Array.isArray(run.data().automationIds) ? run.data().automationIds : [],
        automationName: typeof run.data().automationName === 'string' ? run.data().automationName : '',
        action: typeof run.data().action === 'string' ? run.data().action : '',
        status: (['processing', 'waiting', 'succeeded'] as const).find((status) => status === run.data().status) || 'failed',
        contactName: typeof run.data().contactName === 'string' ? run.data().contactName : '',
        steps: Array.isArray(run.data().steps) ? run.data().steps.map((step: Record<string, unknown>) => ({ kind: String(step?.kind || ''), status: String(step?.status || ''), detail: String(step?.detail || '') })) : [],
        responseStatus: typeof run.data().responseStatus === 'number' ? run.data().responseStatus : 0,
        error: typeof run.data().error === 'string' ? run.data().error : '',
        occurredAt: run.data().occurredAt as Timestamp | undefined,
        updatedAt: run.data().updatedAt as Timestamp | undefined,
      })));
    }, (cause) => setError(cause.message));
  }, [workspace]);

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(query(collection(db, 'workspaces', workspace.id, 'tasks'), orderBy('dueAt', 'asc'), limit(50)), (snapshot) => {
      setTasks(snapshot.docs.map((task) => ({
        id: task.id,
        title: typeof task.data().title === 'string' ? task.data().title : 'Follow up',
        status: task.data().status === 'completed' ? 'completed' as const : 'open' as const,
        contactName: typeof task.data().contactName === 'string' ? task.data().contactName : 'Customer',
        channel: typeof task.data().channel === 'string' ? task.data().channel : '',
        conversationId: typeof task.data().conversationId === 'string' ? task.data().conversationId : '',
        dueAt: task.data().dueAt as Timestamp | undefined,
        updatedAt: task.data().updatedAt as Timestamp | undefined,
      })).sort((a, b) => {
        if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
        return (a.dueAt?.toMillis() || Number.MAX_SAFE_INTEGER) - (b.dueAt?.toMillis() || Number.MAX_SAFE_INTEGER);
      }).slice(0, 12));
    }, (cause) => setError(cause.message));
  }, [workspace]);

  useEffect(() => {
    if (!db || !workspace) return undefined;
    return onSnapshot(doc(db, 'workspaces', workspace.id, 'connections', 'n8n'), (snapshot) => {
      const data = snapshot.data();
      setN8nReady(Boolean(snapshot.exists() && data?.status === 'connected' && data?.health === 'healthy' && data?.webhookConfigured === true));
      setN8nAdvancedReady(Boolean(snapshot.exists() && data?.status === 'connected' && data?.health === 'healthy' && data?.advancedConfigured === true));
    }, () => {
      setN8nReady(false);
      setN8nAdvancedReady(false);
    });
  }, [workspace]);

  const syncN8nWorkflows = useCallback(async () => {
    if (!user || !workspace || !n8nAdvancedReady) return;
    setN8nSyncState('syncing');
    setN8nSyncError('');
    try {
      const response = await fetch('/api/integrations/n8n/connect?action=workflows', {
        method: 'POST',
        headers: { Authorization: `Bearer ${await user.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspace.id }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; workflows?: { editorUrl?: string; workflows?: N8nWorkflow[] } };
      if (!response.ok) throw new Error(payload.error || 'n8n workflows could not be synced.');
      setN8nWorkflows(Array.isArray(payload.workflows?.workflows) ? payload.workflows.workflows : []);
      setN8nEditorUrl(typeof payload.workflows?.editorUrl === 'string' ? payload.workflows.editorUrl : '');
      setN8nSyncState('ready');
    } catch (cause) {
      setN8nSyncState('error');
      setN8nSyncError(cause instanceof Error ? cause.message : 'n8n workflows could not be synced.');
    }
  }, [n8nAdvancedReady, user, workspace]);

  useEffect(() => {
    if (n8nAdvancedReady) void syncN8nWorkflows();
    else {
      setN8nWorkflows([]);
      setN8nEditorUrl('');
      setN8nSyncState('idle');
      setN8nSyncError('');
    }
  }, [n8nAdvancedReady, syncN8nWorkflows]);

  const keywordList = [...new Set(keywords.split(',').map((keyword) => keyword.trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean))].slice(0, 20);
  const formReady = Boolean(name.trim() && trigger && (trigger !== keywordTrigger || keywordList.length) && steps.every((step) => stepReady(step, members)));
  const ownMemberId = members.find((member) => member.id === user?.uid)?.id || members[0]?.id || '';
  const changeStep = (index: number, change: Partial<Step> | StepConfig, isConfig = false) => setSteps((current) => current.map((step, position) => position !== index ? step : isConfig ? { ...step, config: { ...step.config, ...change as StepConfig } } : { ...step, ...change as Partial<Step> }));

  const resetBuilder = () => {
    setOpen(false);
    setName('');
    setTrigger('');
    setKeywords('');
    setSteps([{ kind: '', config: {} }]);
  };

  const saveAutomation = async () => {
    if (!db || !workspace || !user || !canEdit || !formReady) return;
    setSaving(true);
    setError('');
    try {
      await addDoc(collection(db, 'workspaces', workspace.id, 'automations'), {
        name: name.trim().slice(0, 120), trigger, ...(trigger === keywordTrigger ? { keywords: keywordList } : {}),
        steps: steps.map((step) => ({ kind: step.kind, config: savedConfig(step, members) })),
        status: 'draft', createdBy: user.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
      resetBuilder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The automation draft could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  const removeAutomation = async (automationId: string) => {
    if (!db || !workspace || !canEdit) return;
    setError('');
    try {
      await deleteDoc(doc(db, 'workspaces', workspace.id, 'automations', automationId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The automation draft could not be removed.');
    }
  };

  // Why an automation cannot be switched on yet, or '' when it can.
  const blockedReason = (automation: Automation) => {
    if (automation.steps.some((step) => step.kind === 'Send to n8n') && !n8nReady) return 'Connect and verify n8n Cloud before activating this automation.';
    if (automation.steps.some((step) => step.kind === 'Call a verified webhook') && !webhookReady) return 'Connect and verify an HTTPS endpoint before activating this automation.';
    if (automation.trigger === keywordTrigger && !automation.keywords.length) return 'Add at least one word or phrase before activation.';
    return automation.steps.length && automation.steps.every((step) => stepReady(step, members)) ? '' : 'Complete every step before activation.';
  };

  const changeAutomationStatus = async (automation: Automation) => {
    if (!db || !workspace || !canEdit || (blockedReason(automation) && automation.status !== 'active')) return;
    setChangingId(automation.id);
    setError('');
    try {
      await updateDoc(doc(db, 'workspaces', workspace.id, 'automations', automation.id), {
        status: automation.status === 'active' ? 'paused' : 'active',
        updatedAt: serverTimestamp(),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The automation status could not be changed.');
    } finally {
      setChangingId('');
    }
  };

  const changeTaskStatus = async (task: FollowUpTask) => {
    if (!user || !workspace || !canEdit || changingTaskId) return;
    setChangingTaskId(task.id);
    setError('');
    try {
      const response = await fetch('/api/widget/message', {
        method: 'POST',
        headers: { Authorization: `Bearer ${await user.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'task_update',
          action: task.status === 'completed' ? 'reopen_task' : 'complete_task',
          workspaceId: workspace.id,
          taskId: task.id,
          requestId: requestId(),
        }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'The follow-up task could not be updated.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The follow-up task could not be updated.');
    } finally {
      setChangingTaskId('');
    }
  };

  const otherRuns = runs.filter((run) => !automations.some((automation) => run.automationId === automation.id || run.automationIds.includes(automation.id))).slice(0, 8);

  return (
    <div className="workspace-page">
      <header className="workspace-page-heading">
        <div><h1>Automations</h1><p>When something happens, run a short list of steps: tag, wait, check, message, hand over.</p></div>
        {canEdit && <button type="button" className="workspace-primary-action" onClick={() => setOpen(true)}><Plus aria-hidden="true" /> New automation</button>}
      </header>
      {error && <p className="workspace-inline-error" role="alert">{error}</p>}

      {automations.length ? <section className="automation-list">{automations.map((automation) => {
        const statusTitle = blockedReason(automation);
        // ponytail: the last 40 runs of the workspace are grouped here; give each automation its own query when one of them crowds out the rest.
        const lastRuns = runs.filter((run) => run.automationId === automation.id || run.automationIds.includes(automation.id)).slice(0, 3);
        return <article key={automation.id}>
          <span><Workflow aria-hidden="true" /></span>
          <div>
            <strong>{automation.name}</strong>
            <p><b>When</b> {automation.trigger}{automation.keywords.length ? `: ${automation.keywords.join(', ')}` : ''}</p>
            <ol className="automation-steps">{automation.steps.map((step, index) => <li key={index}>{stepSummary(step)}</li>)}</ol>
            {lastRuns.length > 0 && <ul className="automation-last-runs" aria-label={`Last runs of ${automation.name}`}>{lastRuns.map((run) => <li key={run.id}>
              <p><span className={`is-${run.status}`}>{runStatusLabels[run.status]}</span> {shortTime((run.updatedAt || run.occurredAt)?.toDate())}{run.contactName ? ` · ${run.contactName}` : ''}</p>
              {run.steps.length ? <ol>{run.steps.map((result, index) => <li key={index} className={`is-${result.status}`}>{result.kind}: {stepResultText(result)}</li>)}</ol> : <small>{[destinationLabels[run.destination] || run.destination, run.responseStatus ? `HTTP ${run.responseStatus}` : '', run.error].filter(Boolean).join(' · ')}</small>}
            </li>)}</ul>}
          </div>
          <div className="automation-list__actions">
            <small className={`is-${automation.status}`}>{automation.status}</small>
            {canEdit && <button type="button" className="is-status" title={statusTitle} disabled={changingId === automation.id || (Boolean(statusTitle) && automation.status !== 'active')} onClick={() => void changeAutomationStatus(automation)}>{changingId === automation.id ? 'Saving…' : automation.status === 'active' ? 'Pause' : 'Activate'}</button>}
            {canEdit && <button type="button" onClick={() => void removeAutomation(automation.id)}>Remove</button>}
          </div>
        </article>;
      })}</section> : <section className={`workspace-empty${n8nAdvancedReady ? ' is-compact' : ''}`}><span><Workflow aria-hidden="true" /></span><h2>No ORIN automations yet</h2><p>{canEdit ? 'Create a simple automation here. Advanced n8n workflows appear separately below.' : 'An owner or editor can create the first automation for this workspace.'}</p>{canEdit && <button type="button" className="workspace-secondary-action" onClick={() => setOpen(true)}>Create an automation</button>}</section>}

      {n8nAdvancedReady && <section className="n8n-workflow-sync" aria-labelledby="n8n-workflow-sync-title">
        <header>
          <div><span>Advanced workflows</span><h2 id="n8n-workflow-sync-title">n8n Cloud</h2><p>ORIN shows the live workflow status. Editing and execution stay in n8n.</p></div>
          <div>{n8nEditorUrl && <a href={`${n8nEditorUrl}/home/workflows`} target="_blank" rel="noopener noreferrer">Open n8n <ExternalLink aria-hidden="true" /></a>}<button type="button" disabled={n8nSyncState === 'syncing'} onClick={() => void syncN8nWorkflows()}><RefreshCw aria-hidden="true" /> {n8nSyncState === 'syncing' ? 'Syncing…' : 'Sync now'}</button></div>
        </header>
        {n8nSyncError && <p className="workspace-inline-error" role="alert">{n8nSyncError}</p>}
        {n8nSyncState === 'syncing' && !n8nWorkflows.length ? <div className="n8n-workflow-sync__empty">Reading workflows from n8n Cloud…</div> : n8nWorkflows.length ? <div className="n8n-workflow-sync__list">{n8nWorkflows.map((workflow) => <article key={workflow.id}>
          <span><Workflow aria-hidden="true" /></span>
          <div><strong>{workflow.name}</strong><small>{workflow.nodeCount ? `${workflow.nodeCount} ${workflow.nodeCount === 1 ? 'node' : 'nodes'}` : 'Workflow'}{workflow.updatedAt ? ` · updated ${new Date(workflow.updatedAt).toLocaleDateString('en-PH', { month: 'short', day: 'numeric' })}` : ''}</small></div>
          <em className={workflow.active ? 'is-active' : 'is-inactive'}>{workflow.active ? 'Active' : 'Inactive'}</em>
          {n8nEditorUrl && <a href={`${n8nEditorUrl}/workflow/${encodeURIComponent(workflow.id)}`} target="_blank" rel="noopener noreferrer">Edit in n8n <ExternalLink aria-hidden="true" /></a>}
        </article>)}</div> : n8nSyncState === 'ready' ? <div className="n8n-workflow-sync__empty"><strong>No n8n workflows yet.</strong><span>Create the first advanced workflow in n8n, then sync it here.</span>{n8nEditorUrl && <a href={`${n8nEditorUrl}/home/workflows`} target="_blank" rel="noopener noreferrer">Create in n8n <ExternalLink aria-hidden="true" /></a>}</div> : null}
      </section>}

      {tasks.length > 0 && <section className="automation-tasks" aria-labelledby="follow-up-tasks-title">
        <header><div><span>Team queue</span><h2 id="follow-up-tasks-title">Follow-up tasks</h2></div><small>{tasks.filter((task) => task.status === 'open').length} open</small></header>
        {tasks.map((task) => <article key={task.id} className={`is-${task.status}`}>
          <span>{task.status === 'completed' ? <CheckCircle2 aria-hidden="true" /> : <Clock3 aria-hidden="true" />}</span>
          <div><strong>{task.title}</strong><small>{task.contactName}{task.channel ? ` · ${task.channel}` : ''}</small></div>
          <time>{task.dueAt?.toDate().toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) || 'No due time'}</time>
          {task.conversationId ? <Link to="/app/inbox">Open inbox</Link> : <span />}
          {canEdit ? <button type="button" disabled={changingTaskId === task.id} onClick={() => void changeTaskStatus(task)}>{changingTaskId === task.id ? 'Saving…' : task.status === 'completed' ? 'Reopen' : 'Complete'}</button> : <span />}
        </article>)}
      </section>}

      {otherRuns.length > 0 && <section className="automation-runs" aria-labelledby="automation-runs-title">
        <header><div><span>Execution history</span><h2 id="automation-runs-title">Other activity</h2></div><small>Direct n8n deliveries and runs of removed automations</small></header>
        {otherRuns.map((run) => {
          const eventLabel = eventLabels[run.eventType] || run.eventType.replaceAll('.', ' ');
          const detail = [eventLabel, destinationLabels[run.destination] || run.destination, run.responseStatus ? `HTTP ${run.responseStatus}` : '', run.error].filter(Boolean).join(' · ');
          return <article key={run.id}><span className={`is-${run.status}`}>{runStatusLabels[run.status]}</span><div><strong>{run.automationName || run.action || eventLabel}</strong><small>{detail}</small></div><time>{shortTime((run.updatedAt || run.occurredAt)?.toDate())}</time></article>;
        })}
      </section>}

      {open && <div className="automation-dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) resetBuilder(); }}>
        <section className="automation-dialog" role="dialog" aria-modal="true" aria-labelledby="automation-title">
          <header><div><span>New automation</span><h2 id="automation-title">When this happens, do these steps.</h2></div><button type="button" aria-label="Close automation builder" onClick={resetBuilder}><X aria-hidden="true" /></button></header>
          <div className="automation-dialog__body">
            <label><span>Automation name</span><input value={name} maxLength={120} onChange={(event) => setName(event.currentTarget.value)} placeholder="Example: Tag every new sales inquiry" /></label>
            <fieldset><legend>When this happens</legend>{triggerOptions.map((option) => <button key={option} type="button" className={trigger === option ? 'is-selected' : ''} onClick={() => setTrigger(option)}><span>{option}</span>{trigger === option && <Check aria-hidden="true" />}</button>)}</fieldset>
            {trigger === keywordTrigger && <label className="automation-keywords"><span>Words or phrases</span><input value={keywords} maxLength={600} onChange={(event) => setKeywords(event.currentTarget.value)} placeholder="Example: price, how much, book a call" /><small>Separate them with commas. Capital letters do not matter. Works on Messenger, Instagram, WhatsApp and website chat.</small></label>}

            <div className="automation-steps-editor">
              <span>Then do these steps, in order</span>
              <ol>{steps.map((step, index) => {
                const { config } = step;
                const blocked = step.kind === 'Send to n8n' && !n8nReady ? 'Save the draft now, then connect n8n Cloud before activation.' : step.kind === 'Call a verified webhook' && !webhookReady ? 'Save the draft now, then verify an HTTPS endpoint in Integrations before activation.' : '';
                return <li key={index}>
                  <div>
                    <select aria-label={`Step ${index + 1}`} value={step.kind} onChange={(event) => changeStep(index, { kind: event.currentTarget.value, config: defaultConfig(event.currentTarget.value, ownMemberId) })}><option value="">Choose a step</option>{stepOptions.map((option) => <option key={option.name} value={option.name}>{option.name}</option>)}</select>
                    {steps.length > 1 && <button type="button" onClick={() => setSteps((current) => current.filter((_, position) => position !== index))}>Remove</button>}
                  </div>
                  {step.kind === 'Add a contact tag' && <input aria-label="Tag to add" value={config.tag || ''} maxLength={32} onChange={(event) => changeStep(index, { tag: event.currentTarget.value }, true)} placeholder="Tag to add. Example: Qualified lead" />}
                  {step.kind === 'Create a follow-up task' && <div><input aria-label="Task title" value={config.taskTitle || ''} maxLength={120} onChange={(event) => changeStep(index, { taskTitle: event.currentTarget.value }, true)} placeholder="Task title" /><select aria-label="Due" value={config.delayMinutes} onChange={(event) => changeStep(index, { delayMinutes: Number(event.currentTarget.value) }, true)}>{followUpOptions.map((option) => <option key={option.value} value={option.value}>Due {option.label}</option>)}</select></div>}
                  {step.kind === 'Notify a team member' && <div><select aria-label="Notify" value={config.memberId || ''} onChange={(event) => changeStep(index, { memberId: event.currentTarget.value }, true)}><option value="">Choose a teammate</option>{members.map((member) => <option key={member.id} value={member.id}>{member.name}{member.email ? ` · ${member.email}` : ''}</option>)}</select><input aria-label="Notification title" value={config.notificationTitle || ''} maxLength={100} onChange={(event) => changeStep(index, { notificationTitle: event.currentTarget.value }, true)} placeholder="Notification title" /></div>}
                  {step.kind === 'Wait' && <select aria-label="Wait for" value={config.delayMinutes} onChange={(event) => changeStep(index, { delayMinutes: Number(event.currentTarget.value) }, true)}>{followUpOptions.map((option) => <option key={option.value} value={option.value}>{delayLabel(option.value)}</option>)}</select>}
                  {step.kind === 'Only continue if' && <div><select aria-label="Check" value={config.check} onChange={(event) => changeStep(index, { check: event.currentTarget.value, value: '' }, true)}>{checkOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>{config.check === 'tag' ? <input aria-label="Tag" value={config.value || ''} maxLength={32} onChange={(event) => changeStep(index, { value: event.currentTarget.value }, true)} placeholder="Tag" /> : <select aria-label="Value" value={config.value || ''} onChange={(event) => changeStep(index, { value: event.currentTarget.value }, true)}><option value="">Choose</option>{(config.check === 'stage' ? stageOptions : channelOptions).map((option) => <option key={option} value={option}>{option}</option>)}</select>}</div>}
                  {step.kind === 'Set contact stage' && <select aria-label="Stage" value={config.stage} onChange={(event) => changeStep(index, { stage: event.currentTarget.value }, true)}>{stageOptions.map((option) => <option key={option} value={option}>{option}</option>)}</select>}
                  {step.kind === 'Send a message to the customer' && <textarea aria-label="Message" rows={3} value={config.message || ''} maxLength={1_000} onChange={(event) => changeStep(index, { message: event.currentTarget.value }, true)} placeholder="Message to send" />}
                  {step.kind && <small>{blocked || stepOptions.find((option) => option.name === step.kind)?.detail}</small>}
                </li>;
              })}</ol>
              <button type="button" disabled={steps.length >= 10} onClick={() => setSteps((current) => [...current, { kind: '', config: {} }])}><Plus aria-hidden="true" /> Add step</button>
            </div>
          </div>
          <footer><button type="button" onClick={resetBuilder}>Cancel</button><button type="button" className="is-primary" disabled={saving || !formReady} onClick={() => void saveAutomation()}>{saving ? 'Saving…' : 'Save draft'}</button></footer>
        </section>
      </div>}
    </div>
  );
}
