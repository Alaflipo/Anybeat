import { createTheme, ThemeProvider } from "@mui/material/styles"
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'

const theme = createTheme({
  palette: {
    primary: { main: "#bf453a" },
    error: { main: "#bf453a" },
    text: { primary: "#30332d", secondary: "#6d6c61" },
    divider: "#e4ded3",
  },
  typography: { fontFamily: '"Roboto", sans-serif' },
  components: {
    MuiButton: {
      styleOverrides: {
        root: { borderRadius: 999, textTransform: "none", paddingInline: 16 },
      },
    },
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider theme={theme}>
      <App />
    </ThemeProvider>
  </StrictMode>,
)
