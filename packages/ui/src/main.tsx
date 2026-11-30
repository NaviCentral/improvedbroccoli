import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './theme/tokens.css';
import './theme/base.css';
import { App } from './App';
import { appSettings } from './app-settings';
import { startTheme } from './theme/theme';

// The theme follows the settings (the up and down colours); it marks the window now and at every change.
startTheme(appSettings);

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
