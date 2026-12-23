import { definePart, runSections } from '../part';
import core from './tools/core';
import qr from './tools/qr';
import random from './tools/random';
import dns from './tools/dns';
import netscan from './tools/netscan';

export default definePart({
  name: 'tools',
  summary: 'Small tools: JWT decode and verify, and the JWT tab; the QR code encoder and its tab; random strings, also into the clipboard for an agent; DNS lookup against a fake DNS server; the network scanner on the loopback block',
  run: (t) => runSections(t, 'tools', { core, qr, random, dns, netscan }),
});
