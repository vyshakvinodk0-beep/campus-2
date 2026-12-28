import React, { createContext, useContext, useState, useEffect } from 'react';
import { authAPI, getStoredToken } from '../services/api';

const AuthContext = createContext();

function storeToken(token, rememberMe = true) {
  localStorage.removeItem('token');
  sessionStorage.removeItem('token');
  if (!token) return;
  if (rememberMe) {
    localStorage.setItem('token', token);
  } else {
    sessionStorage.setItem('token', token);
  }
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const initAuth = async () => {
      const token = getStoredToken();
      if (token) {
        try {
          const res = await authAPI.getMe();
          setUser(res.data);
        } catch {
          localStorage.removeItem('token');
          sessionStorage.removeItem('token');
          setUser(null);
        }
      } else {
        setUser(null);
      }
      setLoading(false);
    };
    initAuth();
  }, []);

  const login = async (emailOrUser, passwordOrToken, rememberMe = true) => {
    sessionStorage.removeItem('session_expired');
    if (typeof emailOrUser === 'object' && emailOrUser !== null) {
      if (passwordOrToken) {
        storeToken(passwordOrToken, rememberMe);
      }
      setUser(emailOrUser);
      return emailOrUser;
    }

    const res = await authAPI.login(emailOrUser, passwordOrToken, rememberMe);
    storeToken(res.data.access_token, rememberMe);
    setUser(res.data.user);
    return res.data.user;
  };

  const register = async (userData) => {
    sessionStorage.removeItem('session_expired');
    const res = await authAPI.register(userData);
    storeToken(res.data.access_token, true);
    setUser(res.data.user);
    return res.data.user;
  };

  const googleOAuth = async (payload) => {
    sessionStorage.removeItem('session_expired');
    const res = await authAPI.googleOAuth(payload);
    if (res.data && res.data.access_token) {
      storeToken(res.data.access_token, true);
      setUser(res.data.user);
    }
    return res.data;
  };

  const verifyAndLoginOtp = async (email, otp, purpose = 'login', rememberMe = true) => {
    sessionStorage.removeItem('session_expired');
    const res = await authAPI.verifyOtp(email, otp, purpose);
    if (res.data && res.data.access_token) {
      storeToken(res.data.access_token, rememberMe);
      setUser(res.data.user);
    }
    return res.data;
  };

  const logout = async () => {
    try {
      await authAPI.logout();
    } catch {
      // ignore if token already expired
    }
    localStorage.removeItem('token');
    sessionStorage.removeItem('token');
    sessionStorage.removeItem('session_expired');
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{
      user,
      loading,
      login,
      googleOAuth,
      register,
      verifyAndLoginOtp,
      logout,
      isSimulating: false,
      sandboxEnabled: false
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
