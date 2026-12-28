import { createVuetify, type ThemeDefinition } from 'vuetify';

export const md3LightTheme: ThemeDefinition = {
  dark: false,
  colors: {
    primary: '#1B5E8A',
    'on-primary': '#FFFFFF',
    'primary-container': '#CDE5FF',
    'on-primary-container': '#001D33',
    secondary: '#4E6070',
    'on-secondary': '#FFFFFF',
    'secondary-container': '#D2E5F7',
    'on-secondary-container': '#0B1D2B',
    tertiary: '#5F5A7D',
    'on-tertiary': '#FFFFFF',
    'tertiary-container': '#E5DEFF',
    'on-tertiary-container': '#1B1736',
    error: '#BA1A1A',
    'on-error': '#FFFFFF',
    'error-container': '#FFDAD6',
    'on-error-container': '#410002',
    background: '#F7F9FC',
    'on-background': '#181C20',
    surface: '#F7F9FC',
    'on-surface': '#181C20',
    'surface-variant': '#DFE3E9',
    'on-surface-variant': '#42474E',
    'surface-bright': '#F7F9FC',
    'surface-light': '#F1F4F9',
    outline: '#72777F',
    'outline-variant': '#C2C7CF',
    info: '#005FAF',
    success: '#176840',
    warning: '#8A5A00',
  },
};

export const md3DarkTheme: ThemeDefinition = {
  dark: true,
  colors: {
    primary: '#94CCFF',
    'on-primary': '#003354',
    'primary-container': '#004A76',
    'on-primary-container': '#CDE5FF',
    secondary: '#B6C9DB',
    'on-secondary': '#213241',
    'secondary-container': '#374958',
    'on-secondary-container': '#D2E5F7',
    tertiary: '#C9C1EA',
    'on-tertiary': '#312C4C',
    'tertiary-container': '#474264',
    'on-tertiary-container': '#E5DEFF',
    error: '#FFB4AB',
    'on-error': '#690005',
    'error-container': '#93000A',
    'on-error-container': '#FFDAD6',
    background: '#101418',
    'on-background': '#E0E2E8',
    surface: '#101418',
    'on-surface': '#E0E2E8',
    'surface-variant': '#31353A',
    'on-surface-variant': '#C2C7CF',
    'surface-bright': '#36393E',
    'surface-light': '#181C20',
    outline: '#8C9199',
    'outline-variant': '#42474E',
    info: '#7DC2FF',
    success: '#77DCA5',
    warning: '#F6C851',
  },
};

export const vuetify = createVuetify({
  theme: {
    defaultTheme: 'md3Light',
    themes: {
      md3Light: md3LightTheme,
      md3Dark: md3DarkTheme,
    },
  },
  defaults: {
    VBtn: {
      rounded: 'pill',
      elevation: 0,
    },
    VCard: {
      elevation: 0,
      rounded: 'lg',
    },
    VTextField: {
      variant: 'outlined',
      density: 'comfortable',
      hideDetails: 'auto',
    },
    VSelect: {
      variant: 'outlined',
      density: 'comfortable',
      hideDetails: 'auto',
    },
    VSwitch: {
      color: 'primary',
      inset: true,
      hideDetails: true,
    },
    VChip: {
      rounded: 'lg',
    },
  },
});
