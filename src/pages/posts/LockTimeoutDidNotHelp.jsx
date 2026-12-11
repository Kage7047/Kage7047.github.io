import Article from '../../components/Article.jsx'
import Code from '../../components/Code.jsx'
import BarList from '../../components/charts/BarList.jsx'

// Every number here comes from pg-lockcheck's README and examples/nudgelink/.
const TOC = [
  { id: 'migration', title: 'The migration' },
  { id: 'measure', title: 'Measuring it' },
  { id: 'why', title: 'Why 16 seconds' },
  { id: 'rewrite', title: 'The rewrite' },
  { id: 'limits', title: 'What this does not show' },
  { id: 'keeping', title: 'What I am keeping' },
]

const REPO = 'https://github.com/Kage7047/pg-lockcheck'

export default function LockTimeoutDidNotHelp({ route }) {
  return (
    <Article post={route.post} toc={TOC} readingMinutes={6}>
      <p>
        <a href={REPO}>pg-lockcheck</a> answers one question about a Postgres migration: does it block writes? It does not
        read the SQL and apply rules. It runs the migration on a throwaway server holding your schema and data while
        writers hammer the table, and reports the longest time any write waited on a lock.
      </p>
      <p>
        Its README had a catalogue of textbook cases. Then I pointed it at a migration I had already shipped in{' '}
        <a href="https://nudgelink.co">NudgeLink</a>, the product I build, and it found a 16-second write outage that I had
        reviewed, approved and protected with a <code>lock_timeout</code>.
      </p>

      <h2 id="migration">The migration</h2>
      <p>
        Migration 102 lets a lead be assigned to one of a customer&rsquo;s LinkedIn accounts. A nullable column, a foreign
        key and an index for the inbox query, on <code>leads</code>, the table every part of the product writes to:
      </p>
      <Code lang="python" caption="alembic/versions/102_inbox_assignment.py">{`
def upgrade() -> None:
    op.execute("SET LOCAL lock_timeout = '20s'")
    op.add_column(
        "leads",
        sa.Column("assigned_to_account_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("linkedin_accounts.id", ondelete="SET NULL"), nullable=True),
    )
    op.create_index(
        "ix_leads_client_assigned_to", "leads", ["client_id", "assigned_to_account_id"],
    )
`}</Code>
      <p>
        It looks careful. The column has no default, so adding it changes only the catalog. The <code>lock_timeout</code>{' '}
        is there because an earlier deploy once stalled behind a long transaction. Alembic runs it all in one transaction.
      </p>

      <h2 id="measure">Measuring it</h2>
      <p>
        I migrated a throwaway database to the revision before 102 and dumped the real <code>leads</code> schema: every
        column, index, constraint and trigger. Then I filled it with 1M synthetic leads, no production data, and ran
        pg-lockcheck on Postgres 16 with four writers updating random leads by id the whole time.
      </p>
      <BarList
        title="Longest time a write to leads waited on a lock"
        caption="1M synthetic rows, 4 writers, Postgres 16.16. One run each."
        unit="seconds"
        rows={[
          { label: 'As shipped', detail: 'add column + foreign key + create index, one transaction', value: 16.17 },
          { label: 'Rewritten', detail: 'not valid, validate, create index concurrently', value: 0.004 },
        ]}
      />
      <p>
        The shipped version took 16.19 seconds, and for 16.17 of them no write to <code>leads</code> got through.
      </p>

      <h2 id="why">Why 16 seconds</h2>
      <p>Three things stack up, and review of the migration caught none of them.</p>
      <ol>
        <li>
          <strong>
            <code>lock_timeout</code> limits waiting, not holding.
          </strong>{' '}
          It caps how long the migration waits to <em>get</em> a lock. Once it has the lock, it keeps it as long as the
          migration runs. It protects you from a long transaction that is already open, not from your own slow statement.
        </li>
        <li>
          <strong>A plain index build blocks writes for the whole scan.</strong> <code>CREATE INDEX</code> takes a{' '}
          <code>SHARE</code> lock: reads go on, inserts and updates wait until every row has been read and sorted.
        </li>
        <li>
          <strong>The &ldquo;instant&rdquo; column lock lasts until commit.</strong> <code>ADD COLUMN</code> is fast, but it
          takes an <code>ACCESS EXCLUSIVE</code> lock, and in a transaction a lock is released only at commit. So it was held
          through the index build too, which stops reads of <code>leads</code> as well as writes. pg-lockcheck samples only
          writes, so that part is how Postgres locks work, not something this run measured.
        </li>
      </ol>

      <h2 id="rewrite">The rewrite</h2>
      <p>
        Three transactions instead of one. A <code>-- commit</code> line is how pg-lockcheck splits a file; in Alembic the
        last step goes in an <code>autocommit_block()</code>, because <code>CONCURRENTLY</code> cannot run inside a
        transaction.
      </p>
      <Code lang="sql" caption="102_rewrite.sql">{`
SET lock_timeout = '20s';
ALTER TABLE leads ADD COLUMN assigned_to_account_id UUID;
ALTER TABLE leads ADD CONSTRAINT fk_leads_assigned_to_account_id_linkedin_accounts
  FOREIGN KEY (assigned_to_account_id) REFERENCES linkedin_accounts (id)
  ON DELETE SET NULL NOT VALID;
-- commit
ALTER TABLE leads VALIDATE CONSTRAINT fk_leads_assigned_to_account_id_linkedin_accounts;
-- commit
CREATE INDEX CONCURRENTLY ix_leads_client_assigned_to
  ON leads (client_id, assigned_to_account_id);
`}</Code>
      <p>
        The longest wait fell to 4 milliseconds, and nearly 39,000 writes got through during the run, against 862 before.
        The migration itself took 44 seconds instead of 16, which nobody notices, because nothing waits for it.
      </p>
      <p>
        The uncomfortable part: the same codebase already did this right. An earlier migration on <code>messages</code>{' '}
        builds its index concurrently, with a comment explaining why. The knowledge was there, in one migration, in my
        head on one day. It was not a rule.
      </p>

      <h2 id="limits">What this does not show</h2>
      <ul>
        <li>
          <strong>It is not production&rsquo;s number.</strong> The stall grows with the table. I measured 1M synthetic
          rows, not the real table on the real hardware, so the outage this caused when it shipped could have been shorter
          or longer.
        </li>
        <li>
          <strong>Writes only.</strong> Blocked reads are inferred from the lock modes, not sampled.
        </li>
        <li>
          <strong>One run per version.</strong> The gap between 16 seconds and 4 milliseconds is far beyond run-to-run noise,
          but the exact numbers will move.
        </li>
      </ul>

      <h2 id="keeping">What I am keeping</h2>
      <ul>
        <li>
          <strong>A migration on a big table is guilty until measured.</strong> Run it against the real schema with
          realistic data and writers before it ships, not after.
        </li>
        <li>
          <strong>
            <code>lock_timeout</code> is half a defence.
          </strong>{' '}
          It stops you queueing behind someone else. Only splitting the migration stops everyone else queueing behind you.
        </li>
        <li>
          <strong>Turn good habits into rules.</strong> If one migration builds indexes concurrently and the next does not,
          the codebase has a preference, not a rule.
        </li>
      </ul>
      <p>
        The setup and both migrations are in{' '}
        <a href={`${REPO}/tree/main/examples/nudgelink`}>pg-lockcheck/examples/nudgelink</a>. To run them:
      </p>
      <Code lang="shell" caption="shell">{`
W="update leads set relevance_score = relevance_score + 1
   where id = (select id from lead_ids where n = (select 1 + (random() * 999999)::int))"
pg-lockcheck examples/nudgelink/102_as_written.sql --setup examples/nudgelink/setup.sql --write "$W"
pg-lockcheck examples/nudgelink/102_rewrite.sql   --setup examples/nudgelink/setup.sql --write "$W"
`}</Code>
    </Article>
  )
}
