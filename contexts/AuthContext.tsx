import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { auth, db, firebaseConfigured, googleProvider } from '../services/firebase';
import { ensurePersonalWorkspace, isOrinBootstrapOwner, loadAccessibleWorkspaces, type WorkspaceIdentity } from '../services/workspace';

type AuthContextValue = {
  configured: boolean;
  error: string;
  loading: boolean;
  user: User | null;
  workspace: WorkspaceIdentity | null;
  workspaces: WorkspaceIdentity[];
  switchWorkspace: (workspaceId: string) => void;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const listKey = (uid: string) => `orin.workspaces.${uid}`;
const activeKey = (uid: string) => `orin.activeWorkspace.${uid}`;

// The workspace list this browser saw last, so the app opens at once and checks access in the background.
function rememberedWorkspaces(uid: string): WorkspaceIdentity[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(listKey(uid)) || '[]');
    return Array.isArray(value) ? value.filter((item) => item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.role === 'string') : [];
  } catch { return []; }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(firebaseConfigured);
  const [error, setError] = useState('');
  const [workspace, setWorkspace] = useState<WorkspaceIdentity | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceIdentity[]>([]);

  useEffect(() => {
    if (!auth) {
      setLoading(false);
      return;
    }

    let active = true;
    const unsubscribe = onAuthStateChanged(
      auth,
      async (nextUser) => {
        if (!active) return;
        setUser(nextUser);
        setWorkspace(null);
        setWorkspaces([]);

        if (!nextUser) {
          setLoading(false);
          return;
        }

        if (!db) {
          setError('The ORIN AI workspace database is not configured.');
          setLoading(false);
          return;
        }

        const pick = (list: WorkspaceIdentity[], fallbackId = '') => {
          const savedId = window.localStorage.getItem(activeKey(nextUser.uid)) || '';
          return list.find((candidate) => candidate.id === savedId) || list.find((candidate) => candidate.id === fallbackId) || list[0] || null;
        };
        const remembered = rememberedWorkspaces(nextUser.uid);
        setWorkspaces(remembered);
        setWorkspace(pick(remembered));
        setLoading(!remembered.length);
        try {
          const personalWorkspace = isOrinBootstrapOwner(nextUser)
            ? await ensurePersonalWorkspace(db, nextUser)
            : null;
          if (!active) return;
          const accessible = await loadAccessibleWorkspaces(nextUser);
          if (!active) return;
          if (JSON.stringify(accessible) !== JSON.stringify(remembered)) {
            const nextWorkspace = pick(accessible, personalWorkspace?.id);
            try {
              window.localStorage.setItem(listKey(nextUser.uid), JSON.stringify(accessible));
              if (nextWorkspace) window.localStorage.setItem(activeKey(nextUser.uid), nextWorkspace.id);
            } catch { /* Remembering the list is optional. */ }
            setWorkspaces(accessible);
            setWorkspace(nextWorkspace);
          }
          setError(accessible.length ? '' : 'This account has no ORIN AI workspace yet. Workspaces open after a walkthrough. Book one below, or sign in with the email that was invited.');
        } catch (cause) {
          // A failed check keeps the remembered list: the server and the database rules still decide what can be read.
          if (!active || remembered.length) return;
          setError(cause instanceof Error ? cause.message : 'Your workspace could not be prepared.');
        } finally {
          if (active) setLoading(false);
        }
      },
      (cause) => {
        if (!active) return;
        setError(cause.message);
        setLoading(false);
      },
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    configured: firebaseConfigured,
    error,
    loading,
    user,
    workspace,
    workspaces,
    switchWorkspace: (workspaceId: string) => {
      const nextWorkspace = workspaces.find((candidate) => candidate.id === workspaceId);
      if (!nextWorkspace || !user) return;
      window.localStorage.setItem(activeKey(user.uid), nextWorkspace.id);
      setWorkspace(nextWorkspace);
    },
    signInWithEmail: async (email: string, password: string) => {
      if (!auth) throw new Error('Firebase is not configured for this environment.');
      setError('');
      await signInWithEmailAndPassword(auth, email.trim(), password);
    },
    signInWithGoogle: async () => {
      if (!auth) throw new Error('Firebase is not configured for this environment.');
      setError('');
      await signInWithPopup(auth, googleProvider);
    },
    signOut: async () => {
      try { if (user) window.localStorage.removeItem(listKey(user.uid)); } catch { /* Nothing was remembered. */ }
      if (auth) await firebaseSignOut(auth);
    },
  }), [error, loading, user, workspace, workspaces]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider.');
  return value;
}
