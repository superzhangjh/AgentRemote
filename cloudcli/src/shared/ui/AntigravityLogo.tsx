type AntigravityLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Antigravity. */
const AntigravityLogo = ({ className = 'w-5 h-5' }: AntigravityLogoProps) => (
  <svg
    viewBox="0 0 30 24"
    role="img"
    aria-label="Antigravity"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <defs>
      <linearGradient id="antigravity-brand" x1="5" y1="21" x2="24" y2="4" gradientUnits="userSpaceOnUse">
        <stop offset="0" stopColor="#2f7df6" />
        <stop offset="0.45" stopColor="#34a853" />
        <stop offset="0.72" stopColor="#fbbc05" />
        <stop offset="1" stopColor="#ea4335" />
      </linearGradient>
    </defs>
    <path
      d="M6.9 21C6 21 5.4 20.1 5.7 19.3C8.7 9.2 11.8 4 15 4C18.2 4 21.3 9.2 24.3 19.3C24.6 20.1 24 21 23.1 21C21.8 21 19.3 20 17.3 18.3C16.5 17.6 15.7 17.1 15 17.1C14.3 17.1 13.5 17.6 12.7 18.3C10.7 20 8.2 21 6.9 21Z"
      fill="url(#antigravity-brand)"
    />
  </svg>
);

export default AntigravityLogo;
