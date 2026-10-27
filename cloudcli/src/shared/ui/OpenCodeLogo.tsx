type OpenCodeLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is OpenCode. */
const OpenCodeLogo = ({ className = 'w-5 h-5' }: OpenCodeLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="OpenCode"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    {/* Official OpenCode mark; source: MIT-licensed Lobe Icons, opencode.svg. */}
    <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" fill="currentColor" fillRule="evenodd" />
  </svg>
);

export default OpenCodeLogo;
