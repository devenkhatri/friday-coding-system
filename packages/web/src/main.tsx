import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { ToastProvider } from './ui';
import { ErrorBoundary, ErrorScreen } from './components/ErrorBoundary';
import { ThemeProvider } from './theme/ThemeProvider';
import { AssistantOverlay } from './assistant/AssistantOverlay';
import { isOverlayWindow } from './assistant/overlayBridge';
import './index.css';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, staleTime: 3000, refetchOnWindowFocus: true },
  },
});

// The desktop assistant's floating window loads this same bundle at /overlay. It
// is not the app: it draws one widget over a transparent background, mirroring
// the main window's assistant (see assistant/overlayBridge.ts), with no routes
// and nothing of its own to fetch.
const overlay = isOverlayWindow();
if (overlay) document.documentElement.classList.add('overlay-window');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* Outermost, so nothing below it - not the theme, not a route, not a
        dialog - can leave the window blank instead of saying what happened. */}
    <ErrorBoundary fallback={error => <ErrorScreen error={error} />}>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            {overlay ? (
              <AssistantOverlay />
            ) : (
              <BrowserRouter>
                <App />
              </BrowserRouter>
            )}
          </ToastProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
