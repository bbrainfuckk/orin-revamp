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

        setLoading(true);
        try {
          const personalWorkspace = isOrinBootstrapOwner(nextUser)
            ? await ensurePersonalWorkspace(db, nextUser)
            : null;
          if (!active) return;
          const accessible = await loadAccessibleWorkspaces(nextUser);
          if (!active) return;
          if (!accessible.length) {
            setError('This account has no ORIN AI workspace yet. Workspaces open after a walkthrough. Book one below, or sign in with the email that was invited.');
            setLoading(false);
            return;
          }
          const savedWorkspaceId = window.localStorage.getItem(`orin.activeWorkspace.${nextUser.uid}`) || '';
          const nextWorkspace = accessible.find((candidate) => candidate.id === savedWorkspaceId)
            || (personalWorkspace ? accessible.find((candidate) => candidate.id === personalWorkspace.id) : null)
            || accessible[0]
            || null;
          setWorkspaces(accessible);
          setWorkspace(nextWorkspace);
          setError('');
        } catch (cause) {
          if (!active) return;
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
      window.localStorage.setItem(`orin.activeWorkspace.${user.uid}`, nextWorkspace.id);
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
