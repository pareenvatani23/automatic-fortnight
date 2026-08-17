/**
 * Sends a "broker reply" into the fake inbox, with attachments.
 *
 *   npm run send-email -- --app APP-1001 --rule payslips --file ./samples/payslip.txt
 *   npm run send-email -- --app APP-1001 --file a.pdf --file b.pdf   (rule from filenames)
 *   npm run send-email -- --app APP-1001 --rule payslips --file x.pdf --message-id <same>
 *
 * Reusing --message-id is how you reproduce a broker resending the same email:
 * ingestion builds its dedupe key from it.
 */
import { basename } from 'node:path';
import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import { mailConfig } from '../config/env';

interface Args {
  app: string;
  rule?: string;
  files: string[];
  from: string;
  messageId?: string;
  subject?: string;
  /** Send to the plain inbound address instead of the plus-addressed one. */
  noPlusAddress: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    app: '',
    files: [],
    from: 'broker@brokerage.test',
    noPlusAddress: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case '--app':
        args.app = value;
        i += 1;
        break;
      case '--rule':
        args.rule = value;
        i += 1;
        break;
      case '--file':
        args.files.push(value);
        i += 1;
        break;
      case '--from':
        args.from = value;
        i += 1;
        break;
      case '--message-id':
        args.messageId = value;
        i += 1;
        break;
      case '--subject':
        args.subject = value;
        i += 1;
        break;
      case '--no-plus-address':
        args.noPlusAddress = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!args.app) throw new Error('--app <appId> is required');
  if (args.files.length === 0) throw new Error('at least one --file <path> is required');
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [local, domain] = mailConfig.inboundAddress.split('@');
  const to =
    args.rule && !args.noPlusAddress
      ? `${local}+${args.app}.${args.rule}@${domain}`
      : mailConfig.inboundAddress;

  const transporter = nodemailer.createTransport({
    host: mailConfig.smtpHost,
    port: mailConfig.smtpPort,
    secure: false,
    tls: { rejectUnauthorized: false },
  });

  const subject =
    args.subject ?? `Re: Document required [${args.app}${args.rule ? `/${args.rule}` : ''}]`;

  const info = await transporter.sendMail({
    from: args.from,
    to,
    subject,
    messageId: args.messageId,
    text: [
      'Hi, documents attached as requested.',
      '',
      'Regards,',
      'The broker',
      '',
      `> [${args.app}${args.rule ? `/${args.rule}` : ''}]`,
    ].join('\n'),
    attachments: args.files.map((file) => ({
      filename: basename(file),
      content: readFileSync(file),
    })),
  });

  console.log(
    JSON.stringify(
      {
        to,
        subject,
        messageId: info.messageId,
        attachments: args.files.map((file) => basename(file)),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
