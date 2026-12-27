import type { Metadata } from 'next';
import { C, Code, Note, Page, Table } from '../parts';

export const metadata: Metadata = { title: 'Self-hosting' };

const REPO = 'https://github.com/007aneesh/aivoy';
const GUIDE = `${REPO}/blob/main/DEPLOY.md`;

export default function SelfHosting() {
  return (
    <Page
      path="/docs/self-hosting"
      title="Self-hosting"
      lead="aivoy is Apache 2.0 licensed. Run all of it yourself with Docker and Postgres."
      sections={[['try', 'Try it'], ['parts', 'What runs'], ['configure', 'Configure'], ['domain', 'Your own domain'], ['operate', 'Operate']]}
    >
      <h2 id="try">Try it on your computer</h2>
      <p>You need Node 22.12 or later, pnpm 9 and Docker.</p>
      <Code>{`git clone ${REPO}.git && cd aivoy
pnpm install
pnpm aivoy init    # writes .env with a new master key
pnpm aivoy dev     # Postgres, migrations, console, chat service and worker`}</Code>
      <p>
        Open <C>http://localhost:3030/sign-up</C>. If something does not start, <C>pnpm aivoy doctor</C> says what is missing.
      </p>

      <h2 id="parts">What runs</h2>
      <p>One Docker image holds everything. You start it once for each role:</p>
      <Table
        head={['Role', 'What it does']}
        rows={[
          [<C key="r">console</C>, 'This website: the console, the docs and the chat script. Port 3030.'],
          [<C key="r">runtime</C>, 'Answers chats. Port 3040. Run several and any of them can continue any chat.'],
          [<C key="r">worker</C>, 'Reads documents and websites for Knowledge.'],
          [<C key="r">migrate</C>, 'Updates the database, then exits. Run it before each new version.'],
          [<C key="r">doctor</C>, 'Checks the settings and connections, then exits.'],
        ]}
      />
      <p>
        The database is Postgres 14 or later with pgvector 0.8 or later. Redis is optional. For a small installation, the <C>services</C> role runs migrations, the chat service and the worker in one container.
      </p>

      <h2 id="configure">Configure</h2>
      <Table
        head={['Setting', 'What it is']}
        rows={[
          [<C key="s">DATABASE_URL</C>, 'The Postgres connection string.'],
          [<C key="s">AIVOY_MASTER_KEY</C>, <>32 random bytes, from <C>openssl rand -base64 32</C>. It protects every stored provider key. Back it up apart from the database: without it, the keys cannot be read.</>],
          [<C key="s">NEXT_PUBLIC_APP_URL</C>, 'The public address of the console. Also set it when you build the image.'],
          [<C key="s">AIVOY_RUNTIME_URL</C>, 'Where the console reaches the chat service.'],
          [<C key="s">AIVOY_SIGN_UP</C>, <>Set it to <C>invite</C> to let only invited people create an account.</>],
        ]}
      />
      <Note warning>
        Without sign-in settings, anyone who can open the console can create an account with a password. GitHub and Google sign-in are added next to passwords. On a public address, limit sign-up to invited people unless anyone may join.
      </Note>
      <p>
        The <a href={GUIDE}>deployment guide</a> lists every setting. It covers Docker, Vercel with Neon, Render, sign-in, and going from v1 to v2.
      </p>

      <h2 id="domain">Your own domain</h2>
      <p>
        Give the console a domain such as <C>chat.shop.example</C> and set <C>NEXT_PUBLIC_APP_URL</C> to it. The code for your site then uses that domain. Some ad blockers and firewalls stop shared hosting domains, so this makes the chat more reliable.
      </p>

      <h2 id="operate">Operate</h2>
      <ul>
        <li>
          <b>Health:</b> <C>/api/live</C> says that a process runs, and <C>/api/health</C> that it can reach what it needs.
        </li>
        <li>
          <b>Metrics:</b> the chat service and the worker offer Prometheus metrics, or send OpenTelemetry. The repository has tested alert rules.
        </li>
        <li>
          <b>Retention:</b> conversations are deleted after 90 days and run logs after 30. Change this with <C>AIVOY_CONVERSATION_RETENTION_DAYS</C> and <C>AIVOY_RUN_STEPS_RETENTION_DAYS</C>.
        </li>
        <li>
          <b>Forgotten password:</b> <C>pnpm aivoy users reset-password person@example.com</C> prints a new one.
        </li>
      </ul>
    </Page>
  );
}
