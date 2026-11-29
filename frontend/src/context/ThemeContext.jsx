import React, { createContext, useContext, useState, useEffect } from 'react';
import { mockPortfolioData } from '../mockData';

const ThemeContext = createContext();

export const ThemeProvider = ({ children }) => {
  const [themeMode, setThemeModeState] = useState(() => {
    const savedUserTheme = localStorage.getItem('muthu_portfolio_theme_mode');
    const savedAdminDefault = localStorage.getItem('muthu_portfolio_default_theme');
    return savedUserTheme || savedAdminDefault || mockPortfolioData.themeSettings?.themeMode || 'light';
  });

  const setThemeMode = (mode) => {
    setThemeModeState(mode);
    localStorage.setItem('muthu_portfolio_theme_mode', mode);
    document.documentElement.setAttribute('data-theme', mode);
  };

  const setAdminDefaultTheme = (mode) => {
    localStorage.setItem('muthu_portfolio_default_theme', mode);
    localStorage.removeItem('muthu_portfolio_user_selected_theme');
    setThemeMode(mode);
  };

  const toggleTheme = () => {
    const nextMode = themeMode === 'dark' ? 'light' : 'dark';
    localStorage.setItem('muthu_portfolio_user_selected_theme', nextMode);
    setThemeMode(nextMode);
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeMode);
  }, [themeMode]);

  // Keep ThemeContext React state in sync when backend/other-device theme updates arrive
  useEffect(() => {
    const handleRemoteTheme = (event) => {
      const nextMode = event?.detail?.mode;
      if (nextMode === 'light' || nextMode === 'dark') {
        setThemeModeState(nextMode);
        document.documentElement.setAttribute('data-theme', nextMode);
      }
    };
    const handleStorageTheme = (e) => {
      if ((e.key === 'muthu_portfolio_theme_mode' || e.key === 'muthu_portfolio_default_theme') && e.newValue) {
        if (e.newValue === 'light' || e.newValue === 'dark') {
          setThemeModeState(e.newValue);
          document.documentElement.setAttribute('data-theme', e.newValue);
        }
      }
    };
    window.addEventListener('muthu-theme-sync', handleRemoteTheme);
    window.addEventListener('storage', handleStorageTheme);
    return () => {
      window.removeEventListener('muthu-theme-sync', handleRemoteTheme);
      window.removeEventListener('storage', handleStorageTheme);
    };
  }, []);

  return (
    <ThemeContext.Provider value={{ themeMode, theme: themeMode, toggleTheme, setThemeMode, setAdminDefaultTheme }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => useContext(ThemeContext);
