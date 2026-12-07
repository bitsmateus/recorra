import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'NX Cobranças — Cobrança e notificação inteligente',
  description: 'Régua de cobrança e recuperação de recebíveis multi-nicho.',
  applicationName: 'NX Cobranças',
  icons: {
    icon: [
      { url: '/nx-favicon.svg', type: 'image/svg+xml' },
    ],
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  themeColor: '#2C6BC8',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        {/* O padrão é sempre o tema claro. O escuro só é aplicado quando o
            próprio usuário o selecionou e a escolha foi salva. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('recorra_tema');document.documentElement.classList.toggle('dark',t==='dark');}catch(e){document.documentElement.classList.remove('dark');}})();`,
          }}
        />
      </head>
      <body className="font-sans antialiased">
        <div className="backdrop" aria-hidden="true" />
        <div className="backdrop-wash" aria-hidden="true" />
        {children}
      </body>
    </html>
  );
}
