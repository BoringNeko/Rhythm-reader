import { createApp } from 'vue';
import { createPinia } from 'pinia';
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto/700.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import 'material-symbols/outlined.css';
import 'vuetify/styles';
import '@/theme/tokens.css';
import { vuetify } from '@/theme/md3';
import App from './App.vue';

const app = createApp(App);
app.use(createPinia());
app.use(vuetify);
app.mount('#app');
