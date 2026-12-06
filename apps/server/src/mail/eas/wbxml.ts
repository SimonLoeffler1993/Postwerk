/**
 * WBXML-Kodierung für Exchange ActiveSync (MS-ASWBXML).
 *
 * Elemente werden als `{ tag: 'Namensraum:Element', children?, value? }` dargestellt.
 * `value` sind die Rohbytes eines Text- (STR_I) bzw. OPAQUE-Inhalts.
 */

export interface WNode {
  tag: string;
  children?: WNode[];
  value?: Buffer;
  /** Inhalt als OPAQUE kodieren (statt STR_I) */
  opaque?: boolean;
}

const SWITCH_PAGE = 0x00;
const END = 0x01;
const STR_I = 0x03;
const OPAQUE = 0xc3;

/** Code-Pages: Name und Tokens ab 0x05 (Reihenfolge = Tokenwert). `''` = unbenutzt. */
const PAGES: Record<number, [string, string[]]> = {
  0: ['AirSync', ['Sync', 'Responses', 'Add', 'Change', 'Delete', 'Fetch', 'SyncKey', 'ClientId', 'ServerId', 'Status', 'Collection', 'Class', '', 'CollectionId', 'GetChanges', 'MoreAvailable', 'WindowSize', 'Commands', 'Options', 'FilterType', '', '', 'Conflict', 'Collections', 'ApplicationData', 'DeletesAsMoves', '', 'Supported', 'SoftDelete', 'MIMESupport', 'MIMETruncation', 'Wait', 'Limit', 'Partial', 'ConversationMode', 'MaxItems', 'HeartbeatInterval']],
  2: ['Email', ['Attachment', 'Attachments', 'AttName', 'AttSize', 'Att0Id', 'AttMethod', 'AttRemoved', 'Body', 'BodySize', 'BodyTruncated', 'DateReceived', 'DisplayName', 'DisplayTo', 'Importance', 'MessageClass', 'Subject', 'Read', 'To', 'Cc', 'From', 'ReplyTo', 'AllDayEvent', 'Categories', 'Category', 'DTStamp', 'EndTime', 'InstanceType', 'BusyStatus', 'Location', 'MeetingRequest', 'Organizer', 'RecurrenceId', 'Reminder', 'ResponseRequested', 'Recurrences', 'Recurrence', 'Recurrence_Type', 'Recurrence_Until', 'Recurrence_Occurrences', 'Recurrence_Interval', 'Recurrence_DayOfWeek', 'Recurrence_DayOfMonth', 'Recurrence_WeekOfMonth', 'Recurrence_MonthOfYear', 'StartTime', 'Sensitivity', 'TimeZone', 'GlobalObjId', 'ThreadTopic', 'MIMEData', 'MIMETruncated', 'MIMESize', 'InternetCPID', 'Flag', 'FlagStatus', 'ContentClass', 'FlagType', 'CompleteTime', 'DisallowNewTimeProposal']],
  5: ['Move', ['MoveItems', 'Move', 'SrcMsgId', 'SrcFldId', 'DstFldId', 'Response', 'Status', 'DstMsgId']],
  6: ['GetItemEstimate', ['GetItemEstimate', 'Version', 'Collections', 'Collection', 'Class', 'CollectionId', 'DateTime', 'Estimate', 'Response', 'Status']],
  7: ['FolderHierarchy', ['Folders', 'Folder', 'DisplayName', 'ServerId', 'ParentId', 'Type', 'Response', 'Status', 'ContentClass', 'Changes', 'Add', 'Delete', 'Update', 'SyncKey', 'FolderCreate', 'FolderDelete', 'FolderUpdate', 'FolderSync', 'Count', 'Version']],
  13: ['Ping', ['Ping', 'AutdState', 'Status', 'HeartbeatInterval', 'Folders', 'Folder', 'Id', 'Class', 'MaxFolders']],
  14: ['Provision', ['Provision', 'Policies', 'Policy', 'PolicyType', 'PolicyKey', 'Data', 'Status', 'RemoteWipe', 'EASProvisionDoc']],
  15: ['Search', ['Search', '', 'Store', 'Name', 'Query', 'Options', 'Range', 'Status', 'Response', 'Result', 'Properties', 'Total', 'EqualTo', 'Value', 'And', 'Or', 'FreeText', '', 'DeepTraversal', 'LongId', 'RebuildResults', 'LessThan', 'GreaterThan', '', '', 'UserName', 'Password', 'ConversationId', 'Picture', 'MaxSize', 'MaxPictures']],
  17: ['AirSyncBase', ['BodyPreference', 'Type', 'TruncationSize', 'AllOrNone', '', 'Body', 'Data', 'EstimatedDataSize', 'Truncated', 'Attachments', 'Attachment', 'DisplayName', 'FileReference', 'Method', 'ContentId', 'ContentLocation', 'IsInline', 'NativeBodyType', 'ContentType', 'Preview', 'BodyPartPreference', 'BodyPart', 'Status', 'Add', 'Delete', 'ClientId', 'Content', 'Location', 'Annotation', 'Street', 'City', 'State', 'Country', 'PostalCode', 'Latitude', 'Longitude', 'Accuracy', 'Altitude', 'AltitudeAccuracy', 'LocationUri', 'InstanceId']],
  18: ['Settings', ['Settings', 'Status', 'Get', 'Set', 'Oof', 'OofState', 'StartTime', 'EndTime', 'OofMessage', 'AppliesToInternal', 'AppliesToExternalKnown', 'AppliesToExternalUnknown', 'Enabled', 'ReplyMessage', 'BodyType', 'DevicePassword', 'Password', 'DeviceInformation', 'Model', 'IMEI', 'FriendlyName', 'OS', 'OSLanguage', 'PhoneNumber', 'UserInformation', 'EmailAddresses', 'SMTPAddress', 'UserAgent', 'EnableOutboundSMS', 'MobileOperator', 'PrimarySmtpAddress', 'Accounts', 'Account', 'AccountId', 'AccountName', 'UserDisplayName', 'SendDisabled', '', 'RightsManagementInformation']],
  20: ['ItemOperations', ['ItemOperations', 'Fetch', 'Store', 'Options', 'Range', 'Total', 'Properties', 'Data', 'Status', 'Response', 'Version', 'Schema', 'Part', 'EmptyFolderContents', 'DeleteSubFolders', 'UserName', 'Password', 'Move', 'DstFldId', 'ConversationId', 'MoveAlways']],
  21: ['ComposeMail', ['SendMail', 'SmartForward', 'SmartReply', 'SaveInSentItems', 'ReplaceMime', '', 'Source', 'FolderId', 'ItemId', 'LongId', 'InstanceId', 'Mime', 'ClientId', 'Status', 'AccountId', '', 'Forwardees', 'Forwardee', 'ForwardeeName', 'ForwardeeEmail']],
  22: ['Email2', ['UmCallerID', 'UmUserNotes', 'UmAttDuration', 'UmAttOrder', 'ConversationId', 'ConversationIndex', 'LastVerbExecuted', 'LastVerbExecutionTime', 'ReceivedAsBcc', 'Sender', 'CalendarType', 'IsLeapMonth', 'AccountId', 'FirstDayOfWeek', 'MeetingMessageType', '', 'IsDraft', 'Bcc', 'Send']],
};

const TAG_TO_TOKEN = new Map<string, { page: number; token: number }>();
const TOKEN_TO_TAG = new Map<number, string>();
for (const [p, [ns, tags]] of Object.entries(PAGES)) {
  const page = Number(p);
  tags.forEach((name, i) => {
    if (!name) return;
    const token = 0x05 + i;
    TAG_TO_TOKEN.set(`${ns}:${name}`, { page, token });
    TOKEN_TO_TAG.set((page << 8) | token, `${ns}:${name}`);
  });
}

/* --------------------------- Aufbau --------------------------- */

type Child = WNode | string | number | Buffer | null | undefined | false | Child[];

/** Element bauen: Text, Zahl → STR_I; Buffer → OPAQUE; Arrays werden flachgeklopft */
export function el(tag: string, ...content: Child[]): WNode {
  if (!TAG_TO_TOKEN.has(tag)) throw new Error(`Unbekanntes WBXML-Element: ${tag}`);
  const node: WNode = { tag };
  const kids: WNode[] = [];
  const add = (c: Child) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) return c.forEach(add);
    if (Buffer.isBuffer(c)) {
      node.value = c;
      node.opaque = true;
    } else if (typeof c === 'string' || typeof c === 'number') {
      node.value = Buffer.from(String(c), 'utf8');
    } else kids.push(c);
  };
  content.forEach(add);
  if (kids.length) node.children = kids;
  return node;
}

/* ------------------------- Kodierung ------------------------- */

function mbUint(n: number): number[] {
  const out = [n & 0x7f];
  n >>>= 7;
  while (n > 0) {
    out.unshift((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  return out;
}

export function encode(root: WNode): Buffer {
  const chunks: Buffer[] = [Buffer.from([0x03, 0x01, 0x6a, 0x00])];
  let page = 0;
  const walk = (n: WNode) => {
    const t = TAG_TO_TOKEN.get(n.tag);
    if (!t) throw new Error(`Unbekanntes WBXML-Element: ${n.tag}`);
    if (t.page !== page) {
      chunks.push(Buffer.from([SWITCH_PAGE, t.page]));
      page = t.page;
    }
    const hasContent = !!n.children?.length || n.value !== undefined;
    chunks.push(Buffer.from([hasContent ? t.token | 0x40 : t.token]));
    if (!hasContent) return;
    if (n.value !== undefined) {
      if (n.opaque) {
        chunks.push(Buffer.from([OPAQUE, ...mbUint(n.value.length)]), n.value);
      } else {
        chunks.push(Buffer.from([STR_I]), n.value, Buffer.from([0x00]));
      }
    }
    for (const c of n.children ?? []) walk(c);
    chunks.push(Buffer.from([END]));
  };
  walk(root);
  return Buffer.concat(chunks);
}

/* ------------------------- Dekodierung ------------------------- */

export function decode(buf: Buffer): WNode {
  let pos = 0;
  const byte = () => {
    if (pos >= buf.length) throw new Error('WBXML: unerwartetes Ende');
    return buf[pos++];
  };
  const mb = () => {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const b = byte();
      n = (n << 7) | (b & 0x7f);
      if (!(b & 0x80)) return n >>> 0;
    }
    throw new Error('WBXML: ungültige Länge');
  };

  byte(); // Version
  mb(); // Public ID
  mb(); // Zeichensatz (EAS: immer UTF-8)
  const strTableLen = mb();
  pos += strTableLen;

  let page = 0;
  const readElement = (tok: number): WNode => {
    const token = tok & 0x3f;
    const node: WNode = { tag: TOKEN_TO_TAG.get((page << 8) | token) ?? `${PAGES[page]?.[0] ?? page}:0x${token.toString(16)}` };
    if (tok & 0x80) throw new Error('WBXML: Attribute werden nicht unterstützt');
    if (!(tok & 0x40)) return node;
    const parts: Buffer[] = [];
    for (;;) {
      const b = byte();
      if (b === END) break;
      if (b === SWITCH_PAGE) {
        page = byte();
      } else if (b === STR_I) {
        const start = pos;
        while (buf[pos] !== 0x00) {
          if (pos >= buf.length) throw new Error('WBXML: Zeichenkette ohne Ende');
          pos++;
        }
        parts.push(buf.subarray(start, pos));
        pos++;
      } else if (b === OPAQUE) {
        const len = mb();
        parts.push(buf.subarray(pos, pos + len));
        pos += len;
        node.opaque = true;
      } else {
        (node.children ??= []).push(readElement(b));
      }
    }
    if (parts.length) node.value = parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts);
    return node;
  };

  for (;;) {
    const b = byte();
    if (b === SWITCH_PAGE) page = byte();
    else return readElement(b);
  }
}

/* --------------------------- Abfragen --------------------------- */

/** Erstes Kind auf einem Pfad (`child(n, 'AirSync:Collections', 'AirSync:Collection')`) */
export function child(node: WNode | undefined, ...path: string[]): WNode | undefined {
  let cur = node;
  for (const tag of path) {
    cur = cur?.children?.find((c) => c.tag === tag);
    if (!cur) return undefined;
  }
  return cur;
}

/** Alle direkten Kinder mit diesem Tag */
export function children(node: WNode | undefined, tag?: string): WNode[] {
  return (node?.children ?? []).filter((c) => !tag || c.tag === tag);
}

/** Textinhalt am Pfad (oder undefined) */
export function text(node: WNode | undefined, ...path: string[]): string | undefined {
  const n = path.length ? child(node, ...path) : node;
  if (!n) return undefined;
  return n.value ? n.value.toString('utf8') : '';
}

/** Zahl am Pfad (NaN → undefined) */
export function num(node: WNode | undefined, ...path: string[]): number | undefined {
  const t = text(node, ...path);
  if (t === undefined || t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Lesbare XML-Darstellung (Debugging/Tests) */
export function toXml(n: WNode, indent = ''): string {
  if (!n.children?.length) {
    if (n.value === undefined) return `${indent}<${n.tag}/>`;
    const v = n.opaque ? `[${n.value.length} bytes]` : n.value.toString('utf8');
    return `${indent}<${n.tag}>${v}</${n.tag}>`;
  }
  return `${indent}<${n.tag}>\n${n.children.map((c) => toXml(c, indent + '  ')).join('\n')}\n${indent}</${n.tag}>`;
}
