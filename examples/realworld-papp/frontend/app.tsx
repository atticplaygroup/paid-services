import React from 'react';
import { getDailyBudget } from '../../../applications/papp-sdk/src/browser';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import App from '../baseapp/pages/_app';
import Home from '../baseapp/pages/index';
import Article from './pages/article/[slug]';
import Profile from '../baseapp/pages/profile/[username]';
import Editor from '../baseapp/pages/editor/index';
import Edit from '../baseapp/pages/editor/[slug]';
import Settings from '../baseapp/pages/settings';
import Login from '../baseapp/pages/login';
import Register from '../baseapp/pages/register';
import { callback, conduitBasePath, OidcStateMismatch } from './adapters/oidc';
import NotFound from '../baseapp/pages/404';
const page = (Component: any) => <App Component={Component} pageProps={{}} router={null as any} />;
if (location.pathname === conduitBasePath + '/callback') callback().catch(error => {
  const root = document.getElementById('root')!;
  root.textContent = error.message;
  if (error instanceof OidcStateMismatch) {
    history.replaceState(null, '', conduitBasePath + '/callback');
    const retry = document.createElement('a');
    retry.href = conduitBasePath + '/login';
    retry.textContent = 'Sign in again';
    root.append(document.createElement('br'), retry);
  }
});
else getDailyBudget().then(budget => {
  const label = document.createElement('p'); label.textContent = 'Daily budget: ';
  const value = document.createElement('span'); value.id = 'daily-budget'; value.textContent = budget.dailyBudget; label.append(value); document.body.append(label);
  createRoot(document.getElementById('root')!).render(<BrowserRouter basename={conduitBasePath}><Routes>
  <Route path="/" element={page(Home)} /><Route path="/article/:slug" element={page(Article)} />
  <Route path="/profile/:username" element={page(Profile)} /><Route path="/editor" element={page(Editor)} />
  <Route path="/editor/:slug" element={page(Edit)} /><Route path="/settings" element={page(Settings)} />
  <Route path="/login" element={page(Login)} /><Route path="/register" element={page(Register)} />
  <Route path="*" element={page(NotFound)} />
</Routes></BrowserRouter>);
}).catch(error => { document.getElementById('root')!.textContent = error.message; });
