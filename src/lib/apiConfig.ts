const defaultApiUrl = import.meta.env.DEV
  ? "http://localhost:5000/api"
  : "https://techstore-backend-ds0f.onrender.com/api";

export const API_URL = (
  import.meta.env.VITE_API_URL?.trim() || defaultApiUrl
).replace(/\/+$/, "");
