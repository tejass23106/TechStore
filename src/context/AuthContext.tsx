import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import {
  AuthContext,
  type User,
} from "./AuthContextStore";
import {
  getCurrentUser,
  loginUser,
  registerUser,
  logoutUser,
} from "../lib/api";

async function readAuthentication() {
  try {
    const data = await getCurrentUser();
    return {
      user: data?.user ?? null,
      error: null,
    };
  } catch (error) {
    return {
      user: null,
      error:
        error instanceof Error
          ? error.message
          : "Authentication check failed",
    };
  }
}






export function AuthProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const retryAuthentication = useCallback(async () => {
    setLoading(true);
    setAuthError(null);
    const result = await readAuthentication();
    setUser(result.user);
    setAuthError(result.error);
    setLoading(false);
  }, []);

  useEffect(() => {
    let active = true;
    void readAuthentication().then((result) => {
      if (!active) return;
      setUser(result.user);
      setAuthError(result.error);
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, []);

  async function login(
    email: string,
    password: string
  ) {
    const data = await loginUser(
      email,
      password
    );

    if (data?.user) {
      setUser(data.user);
      setAuthError(null);
    }
  }

  async function register(
    name: string,
    email: string,
    password: string
  ) {
    const data = await registerUser(
      name,
      email,
      password
    );

    if (data?.user) {
      setUser(data.user);
      setAuthError(null);
    }

    return {
      verificationEmailSent:
        data?.verificationEmailSent,
    };
  }

  async function logout() {
    await logoutUser();
    setUser(null);
    setAuthError(null);
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        authError,
        retryAuthentication,
        login,
        register,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

