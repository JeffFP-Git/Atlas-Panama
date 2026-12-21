// Email notification module for Panama Scraper
// Works with SMTP providers (Gmail, SendGrid, AWS SES, etc.) via nodemailer, OR
// Postmark's HTTPS API directly — see sendViaPostmarkApi() below and the note
// at its definition for why the API path exists and is preferred when available.
// Compatible with Docker, Windows, Linux, and EC2

import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';

let transporter = null;

const MIME_TYPES_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain'
};

/**
 * Postmark's Server API Token — reusing SMTP_PASS when SMTP_HOST is Postmark's means
 * no separate Railway variable is required (SMTP_USER/SMTP_PASS were already set to
 * this same token when SMTP was configured). POSTMARK_SERVER_TOKEN can still be set
 * explicitly to override/decouple from the SMTP variables.
 */
function getPostmarkServerToken() {
  if (process.env.POSTMARK_SERVER_TOKEN) return process.env.POSTMARK_SERVER_TOKEN.trim();
  const smtpHost = (process.env.SMTP_HOST || '').toLowerCase();
  if (smtpHost.includes('postmarkapp.com') && process.env.SMTP_PASS) return process.env.SMTP_PASS.trim();
  return null;
}

/**
 * Sends via Postmark's HTTPS API (port 443) instead of SMTP (port 587/465/2525).
 * Added Oct 2026 after discovering Railway blocks outbound SMTP ports on this plan
 * (TCP connect to smtp.postmarkapp.com:587 timed out at the connection stage, not
 * auth — confirmed via Railway logs). The HTTPS API is Postmark's own recommended
 * integration method anyway, not just a workaround, and avoids the egress-port
 * problem entirely since it's a normal HTTPS request.
 */
async function sendViaPostmarkApi({ token, from, to, subject, text, html, attachments }) {
  const postmarkAttachments = [];
  // Each attachment is a file path, or { path, filename } to give it a readable name.
  for (const att of attachments) {
    const filePath = typeof att === 'string' ? att : att.path;
    const fileName = (typeof att === 'object' && att.filename) || path.basename(filePath);
    try {
      const content = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      postmarkAttachments.push({
        Name: fileName,
        Content: content.toString('base64'),
        ContentType: MIME_TYPES_BY_EXT[ext] || 'application/octet-stream'
      });
    } catch (err) {
      console.error(`     ⚠️  Attachment not found/readable, skipping: ${filePath} (${err.message})`);
    }
  }

  const body = {
    From: from,
    To: to,
    Subject: subject,
    TextBody: text,
    HtmlBody: html || text.replace(/\n/g, '<br>'),
    MessageStream: process.env.POSTMARK_MESSAGE_STREAM || 'outbound'
  };
  if (postmarkAttachments.length > 0) body.Attachments = postmarkAttachments;

  const response = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': token
    },
    body: JSON.stringify(body)
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.ErrorCode) {
    const err = new Error(`Postmark API error (HTTP ${response.status}, ErrorCode ${result.ErrorCode}): ${result.Message || 'unknown error'}`);
    err.postmarkResponse = result;
    throw err;
  }

  return result; // { To, SubmittedAt, MessageID, ErrorCode: 0, Message: 'OK' }
}

/**
 * Initialize email transporter from environment variables
 */
function getTransporter() {
  if (transporter) return transporter;

  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 587;
  const smtpSecure = process.env.SMTP_SECURE === '1' || process.env.SMTP_SECURE === 'true';
  const smtpUser = process.env.SMTP_USER;
  const smtpPass = process.env.SMTP_PASS;
  const smtpFrom = process.env.SMTP_FROM || smtpUser;

  // If no SMTP configured, return null (emails will be logged instead)
  if (!smtpHost || !smtpUser || !smtpPass) {
    return null;
  }

  // Warn if using Gmail with what looks like a regular password (too short)
  if (smtpHost && smtpHost.includes('gmail.com') && smtpPass && smtpPass.length < 16) {
    console.warn('⚠️  Gmail requires App Passwords (16+ characters), not regular passwords!');
    console.warn('   Get one at: https://myaccount.google.com/apppasswords');
  }
  
  // Suggest port 465 for Gmail if using 587 and having connection issues
  if (smtpHost && smtpHost.includes('gmail.com') && smtpPort === 587) {
    console.log('ℹ️  Using Gmail with port 587 (TLS). If you experience connection timeouts,');
    console.log('   try port 465 (SSL) instead: SMTP_PORT=465 SMTP_SECURE=1');
  }

  // Gmail-specific configuration
  const isGmail = smtpHost && smtpHost.includes('gmail.com');
  const useSecure = smtpSecure || (isGmail && smtpPort === 465);
  
  // VPN/Proxy support - Check for proxy configuration
  const proxyUrl = process.env.SMTP_PROXY || process.env.HTTP_PROXY || process.env.HTTPS_PROXY;
  
  // Build transport options with increased timeouts for VPN connections
  const transportOptions = {
    host: smtpHost,
    port: smtpPort,
    secure: useSecure, // true for 465, false for other ports
    auth: {
      user: smtpUser,
      pass: smtpPass
    },
    // Common options for various providers
    tls: {
      rejectUnauthorized: process.env.SMTP_REJECT_UNAUTHORIZED !== '0',
      // Gmail-specific TLS options
      ciphers: isGmail ? 'SSLv3' : undefined
    },
    // Connection timeouts - increased for VPN connections
    connectionTimeout: parseInt(process.env.SMTP_CONNECTION_TIMEOUT || '30000', 10), // 30 seconds (increased for VPN)
    greetingTimeout: parseInt(process.env.SMTP_GREETING_TIMEOUT || '15000', 10), // 15 seconds
    socketTimeout: parseInt(process.env.SMTP_SOCKET_TIMEOUT || '90000', 10), // 90 seconds (increased for VPN)
    // Retry configuration
    pool: isGmail, // Use connection pooling for Gmail
    maxConnections: 1,
    maxMessages: 3,
    // Add debug logging if enabled
    debug: process.env.SMTP_DEBUG === '1',
    logger: process.env.SMTP_DEBUG === '1' ? console.log : false
  };
  
  // Note: For VPN issues, try these solutions:
  // 1. Use port 465 with SSL: SMTP_PORT=465 SMTP_SECURE=1
  // 2. Increase timeouts (already done above)
  // 3. Use a VPN-friendly email service (SendGrid, Mailgun, etc.)
  // 4. Configure SOCKS proxy if your VPN supports it
  
  if (proxyUrl) {
    console.log(`🔗 Proxy detected: ${proxyUrl}`);
    console.log('   Note: nodemailer doesn\'t natively support HTTP proxies.');
    console.log('   For VPN issues, try: SMTP_PORT=465 SMTP_SECURE=1 (uses SSL instead of TLS)');
  }
  
  transporter = nodemailer.createTransport(transportOptions);

  return transporter;
}

/**
 * Send an email
 * @param {Object} options - Email options
 * @param {string|string[]} options.to - Recipient email(s)
 * @param {string} options.subject - Email subject
 * @param {string} options.text - Plain text body
 * @param {string} [options.html] - HTML body (optional)
 * @param {string[]} [options.attachments] - Array of file paths to attach
 * @returns {Promise<boolean>} - True if sent successfully, false otherwise
 */
export async function sendEmail({ to, subject, text, html, attachments = [] }) {
  const recipients = Array.isArray(to) ? to : [to].filter(Boolean);

  if (recipients.length === 0) {
    console.log('ℹ️  No email recipients specified; skipping email.');
    return false;
  }

  const postmarkToken = getPostmarkServerToken();
  if (postmarkToken) {
    const from = process.env.SMTP_FROM || process.env.POSTMARK_FROM;
    const startTime = Date.now();
    try {
      console.log(`  📨 Sending via Postmark API to ${recipients.join(', ')}...`);
      const result = await sendViaPostmarkApi({ token: postmarkToken, from, to: recipients.join(', '), subject, text, html, attachments });
      const elapsed = Date.now() - startTime;
      console.log(`✅ Email sent successfully via Postmark API to ${recipients.join(', ')} (took ${elapsed}ms)`);
      console.log(`   Message ID: ${result.MessageID}`);
      console.log(`   From: ${from}`);
      console.log(`   Subject: ${subject}`);
      return true;
    } catch (error) {
      const elapsed = Date.now() - startTime;
      console.error(`❌ Failed to send email via Postmark API after ${elapsed}ms: ${error.message}`);
      if (error.postmarkResponse) console.error(`   Postmark response:`, error.postmarkResponse);
      return false;
    }
  }

  const transporter = getTransporter();
  const smtpFrom = process.env.SMTP_FROM || process.env.SMTP_USER;

  if (!transporter) {
    console.log('ℹ️  SMTP not configured; email would be sent:');
    console.log(`   To: ${recipients.join(', ')}`);
    console.log(`   Subject: ${subject}`);
    console.log(`   Body: ${text.substring(0, 200)}...`);
    return false;
  }

  try {
    console.log('  📎 Preparing attachments...');
    // Prepare attachments
    const fs = await import('fs');
    const attachmentFiles = attachments.map(att => {
      const filePath = typeof att === 'string' ? att : att.path;
      try {
        const stats = fs.statSync(filePath);
        console.log(`     ✓ Found attachment: ${filePath} (${(stats.size / 1024).toFixed(2)} KB)`);
        return typeof att === 'object' && att.filename ? { path: filePath, filename: att.filename } : { path: filePath };
      } catch (err) {
        console.error(`     ⚠️  Attachment not found: ${filePath}`);
        return null;
      }
    }).filter(Boolean);

    console.log(`  📝 Preparing email message...`);
    const mailOptions = {
      from: smtpFrom,
      to: recipients.join(', '),
      subject,
      text,
      html: html || text.replace(/\n/g, '<br>'),
      attachments: attachmentFiles.length > 0 ? attachmentFiles : undefined
    };

    console.log(`  🔌 Connecting to SMTP server (${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587})...`);
    const startTime = Date.now();
    
    // Wrap sendMail in a timeout promise
    const emailTimeout = parseInt(process.env.SMTP_TIMEOUT || '60000', 10); // Default 60 seconds
    const sendPromise = transporter.sendMail(mailOptions);
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`Email sending timed out after ${emailTimeout}ms`));
      }, emailTimeout);
    });

    console.log(`  ⏳ Sending email (timeout: ${emailTimeout}ms)...`);
    const info = await Promise.race([sendPromise, timeoutPromise]);
    
    const elapsed = Date.now() - startTime;
    console.log(`✅ Email sent successfully to ${recipients.join(', ')} (took ${elapsed}ms)`);
    console.log(`   Message ID: ${info.messageId}`);
    console.log(`   From: ${mailOptions.from}`);
    console.log(`   Subject: ${mailOptions.subject}`);
    if (info.response) {
      console.log(`   Server response: ${info.response}`);
    }
    return true;
  } catch (error) {
    console.error(`❌ Failed to send email: ${error.message}`);
    if (error.code) {
      console.error(`   Error code: ${error.code}`);
    }
    if (error.response) {
      console.error(`   Server response: ${error.response}`);
    }
    if (error.responseCode) {
      console.error(`   Response code: ${error.responseCode}`);
    }
    if (error.command) {
      console.error(`   Failed command: ${error.command}`);
    }
    // Provide helpful hints for common errors
    if (error.message.includes('timeout') || error.message.includes('ETIMEDOUT') || error.message.includes('ECONNRESET')) {
      console.error('\n💡 Email sending timed out. Possible causes:');
      console.error('   - Network connectivity issues');
      console.error('   - SMTP server is down or unreachable');
      console.error('   - Firewall blocking SMTP port');
      console.error('   - SMTP server rate limiting');
      console.error('\n   Try:');
      console.error('   - Check your internet connection');
      console.error('   - Verify SMTP_HOST and SMTP_PORT are correct');
      console.error('   - Increase SMTP_TIMEOUT (default: 60000ms) if needed');
      console.error('   - Test with: SMTP_DEBUG=1 node -e "import(\'./lib/email.js\').then(m => m.testEmailConfig())"');
    } else if (error.message.includes('BadCredentials') || error.message.includes('Invalid login') || error.message.includes('535')) {
      if (process.env.SMTP_HOST && process.env.SMTP_HOST.includes('gmail.com')) {
        console.error('\n💡 Gmail requires an App Password, not your regular password!');
        console.error('   1. Go to: https://myaccount.google.com/apppasswords');
        console.error('   2. Generate an App Password for "Mail"');
        console.error('   3. Use that App Password as SMTP_PASS in your .env file');
        console.error('   4. Make sure 2-Factor Authentication is enabled on your Google account');
      } else {
        console.error('\n💡 Check your SMTP credentials:');
        console.error('   - Verify SMTP_USER and SMTP_PASS are correct');
        console.error('   - Some providers require App Passwords instead of regular passwords');
      }
    }
    return false;
  }
}

/**
 * Send email notification for finca pipeline completion
 * @param {Object} options
 * @param {string} options.buildingName - Building/company name
 * @param {string} options.outputPath - Path to output Excel file
 * @param {string} [options.changesPath] - Path to changes Excel file
 * @param {number} options.rowsExtracted - Number of rows extracted
 * @param {boolean} options.hasChanges - Whether changes were detected
 * @param {string} [options.error] - Error message if failed
 */
export async function sendFincaCompletionEmail({ buildingName, outputPath, changesPath, rowsExtracted, hasChanges, error, subscriptionId, accessToken, recipientEmail }) {
  // Use recipientEmail if provided (for subscriptions), otherwise use env vars
  let recipients;
  if (recipientEmail) {
    recipients = [recipientEmail];
  } else {
    recipients = (process.env.FINCA_EMAIL_RECIPIENTS || process.env.ALERT_EMAILS || '')
    .split(/[;,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  }

  if (recipients.length === 0) {
    console.log('ℹ️  No email recipients configured; skipping email notification.');
    if (!recipientEmail) {
    console.log('   Set FINCA_EMAIL_RECIPIENTS or ALERT_EMAILS in .env to enable emails');
    }
    return false;
  }

  // Check if SMTP is configured before attempting to send
  const transporter = getTransporter();
  if (!transporter) {
    console.log('ℹ️  SMTP not configured; email would be sent:');
    console.log(`   To: ${recipients.join(', ')}`);
    console.log('   Configure SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS in .env to send emails');
    return false;
  }

  console.log(`📧 Preparing email notification to: ${recipients.join(', ')}`);

  const subject = error
    ? `❌ Finca Scraper Failed: ${buildingName}`
    : hasChanges
    ? `📊 Finca Scraper: Changes Detected for ${buildingName}`
    : `✅ Finca Scraper Completed: ${buildingName}`;

  let text = '';
  let html = '';

  if (error) {
    text = `Finca Scraper Error\n\n`;
    text += `Building/Company: ${buildingName}\n`;
    text += `Error: ${error}\n`;
    text += `Time: ${new Date().toLocaleString()}\n`;

    html = `
      <h2>Finca Scraper Error</h2>
      <p><strong>Building/Company:</strong> ${buildingName}</p>
      <p><strong>Error:</strong> <code>${error}</code></p>
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
    `;
  } else {
    text = `Finca Scraper Results\n\n`;
    text += `Building/Company: ${buildingName}\n`;
    text += `Rows Extracted: ${rowsExtracted}\n`;
    text += `Changes Detected: ${hasChanges ? 'Yes' : 'No'}\n`;
    text += `Output File: ${outputPath}\n`;
    if (changesPath && hasChanges) {
      text += `Changes File: ${changesPath}\n`;
    }
    text += `Time: ${new Date().toLocaleString()}\n`;

    html = `
      <h2>Finca Scraper Results</h2>
      <p><strong>Building/Company:</strong> ${buildingName}</p>
      <p><strong>Rows Extracted:</strong> ${rowsExtracted}</p>
      <p><strong>Changes Detected:</strong> ${hasChanges ? '<span style="color: red;">Yes</span>' : '<span style="color: green;">No</span>'}</p>
      <p><strong>Output File:</strong> <code>${outputPath}</code></p>
      ${changesPath && hasChanges ? `<p><strong>Changes File:</strong> <code>${changesPath}</code></p>` : ''}
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
    `;

    if (hasChanges) {
      text += `\n⚠️  Changes were detected. Please review the changes file.\n`;
      html += `<p style="color: red; font-weight: bold;">⚠️  Changes were detected. Please review the changes file.</p>`;
    }
  }

  const attachments = [];
  // Always attach main output file if it exists (even when no changes)
  if (!error && outputPath) {
    try {
      const fs = await import('fs');
      if (fs.existsSync(outputPath)) {
        attachments.push(outputPath);
      }
    } catch {}
  }
  // Also attach changes file if changes were detected
  if (!error && changesPath && hasChanges) {
    try {
      const fs = await import('fs');
      if (fs.existsSync(changesPath)) {
        attachments.push(changesPath);
      }
    } catch {}
  }

  return await sendEmail({
    to: recipients,
    subject,
    text,
    html,
    attachments
  });
}

/**
 * Send email notification for main scraper completion
 * @param {Object} options
 * @param {string} options.buildingName - Building name
 * @param {string} options.outputPath - Path to output Excel file
 * @param {string} [options.changesPath] - Path to changes Excel file
 * @param {number} options.propertiesExtracted - Number of properties extracted
 * @param {boolean} options.hasChanges - Whether changes were detected
 * @param {string} [options.error] - Error message if failed
 */
export async function sendMainScraperCompletionEmail({ buildingName, outputPath, changesPath, propertiesExtracted, hasChanges, error }) {
  const recipients = (process.env.ALERT_EMAILS || process.env.FINCA_EMAIL_RECIPIENTS || '')
    .split(/[;,]+/)
    .map(s => s.trim())
    .filter(Boolean);

  if (recipients.length === 0) {
    console.log('ℹ️  No ALERT_EMAILS configured; skipping email notification.');
    console.log('   Set ALERT_EMAILS or FINCA_EMAIL_RECIPIENTS in .env to enable emails');
    return false;
  }

  console.log(`📧 Preparing email notification to: ${recipients.join(', ')}`);

  const subject = error
    ? `❌ Main Scraper Failed: ${buildingName}`
    : hasChanges
    ? `📊 Main Scraper: Changes Detected for ${buildingName}`
    : `✅ Main Scraper Completed: ${buildingName}`;

  let text = '';
  let html = '';

  if (error) {
    text = `Main Scraper Error\n\n`;
    text += `Building: ${buildingName}\n`;
    text += `Error: ${error}\n`;
    text += `Time: ${new Date().toLocaleString()}\n`;

    html = `
      <h2>Main Scraper Error</h2>
      <p><strong>Building:</strong> ${buildingName}</p>
      <p><strong>Error:</strong> <code>${error}</code></p>
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
    `;
  } else {
    text = `Main Scraper Results\n\n`;
    text += `Building: ${buildingName}\n`;
    text += `Properties Extracted: ${propertiesExtracted}\n`;
    text += `Changes Detected: ${hasChanges ? 'Yes' : 'No'}\n`;
    text += `Output File: ${outputPath}\n`;
    if (changesPath && hasChanges) {
      text += `Changes File: ${changesPath}\n`;
    }
    text += `Time: ${new Date().toLocaleString()}\n`;

    html = `
      <h2>Main Scraper Results</h2>
      <p><strong>Building:</strong> ${buildingName}</p>
      <p><strong>Properties Extracted:</strong> ${propertiesExtracted}</p>
      <p><strong>Changes Detected:</strong> ${hasChanges ? '<span style="color: red;">Yes</span>' : '<span style="color: green;">No</span>'}</p>
      <p><strong>Output File:</strong> <code>${outputPath}</code></p>
      ${changesPath && hasChanges ? `<p><strong>Changes File:</strong> <code>${changesPath}</code></p>` : ''}
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
    `;

    if (hasChanges) {
      text += `\n⚠️  Changes were detected. Please review the changes file.\n`;
      html += `<p style="color: red; font-weight: bold;">⚠️  Changes were detected. Please review the changes file.</p>`;
    }
  }

  const attachments = [];
  // Always attach main output file if it exists (even when no changes)
  if (!error && outputPath) {
    try {
      const fs = await import('fs');
      if (fs.existsSync(outputPath)) {
        attachments.push(outputPath);
      }
    } catch {}
  }
  // Also attach changes file if changes were detected
  if (!error && changesPath && hasChanges) {
    try {
      const fs = await import('fs');
      if (fs.existsSync(changesPath)) {
        attachments.push(changesPath);
      }
    } catch {}
  }

  return await sendEmail({
    to: recipients,
    subject,
    text,
    html,
    attachments
  });
}

/**
 * Send the daily monitoring result for a confirmed subscription (see lib/dailyScheduler.js).
 * Used for both the "no changes" and "something changed" outcomes, and for extraction errors.
 * @param {Object} options
 * @param {string} options.recipientEmail
 * @param {string} options.displayName - property/company/foundation name or Folio for the email subject/body
 * @param {boolean} options.hasChanges
 * @param {boolean} [options.isFirstRun] - true when there was no previous snapshot to compare against
 * @param {string[]} [options.changeLines] - plain-language bullet points describing what changed (already in the subscriber's language — see lib/changeDetection.js's `lang` param)
 * @param {string} [options.pdfPath] - path to today's PDF report to attach
 * @param {string} [options.error]
 * @param {'es'|'en'} [options.language] - subscriber's language preference from signup; defaults to Spanish
 * @param {string} [options.previousCheckDate] - "YYYY-MM-DD" date of the last check compared against, for the "no changes since {date}" line
 */
export async function sendMonitoringUpdateEmail({ recipientEmail, displayName, hasChanges, isFirstRun, changeLines = [], pdfPath, error, language, previousCheckDate }) {
  if (!recipientEmail) {
    console.log('ℹ️  No recipient email for monitoring update; skipping.');
    return false;
  }

  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';

  const subject = error
    ? t(lang, 'monitor.errorSubject', { displayName })
    : isFirstRun
    ? t(lang, 'monitor.firstRunSubject', { displayName })
    : hasChanges
    ? t(lang, 'monitor.changeSubject', { displayName })
    : t(lang, 'monitor.noChangesSubject', { displayName });

  const disclaimerText = t(lang, 'monitor.disclaimerText');
  const disclaimerHtml = t(lang, 'monitor.disclaimerHtml');

  let text, html;
  if (error) {
    text = t(lang, 'monitor.errorText', { displayName, error });
    html = t(lang, 'monitor.errorHtml', { displayName, error });
  } else if (isFirstRun) {
    text = t(lang, 'monitor.firstRunText', { displayName, disclaimer: disclaimerText });
    html = t(lang, 'monitor.firstRunHtml', { displayName, disclaimerHtml });
  } else if (hasChanges) {
    const bulletsText = changeLines.map(l => `  • ${l}`).join('\n');
    const bulletsHtml = changeLines.map(l => `<li>${l}</li>`).join('');
    text = t(lang, 'monitor.changesText', { displayName, bullets: bulletsText, disclaimer: disclaimerText });
    html = t(lang, 'monitor.changesHtml', { displayName, bulletsHtml, disclaimerHtml });
  } else {
    const previousDate = formatDateForLang(previousCheckDate, lang);
    text = t(lang, 'monitor.noChangesText', { displayName, previousDate });
    html = t(lang, 'monitor.noChangesHtml', { displayName, previousDate });
  }

  if (!error) {
    const subscribeUrl = `${process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000'}/subscribe`;
    text += '\n' + t(lang, 'monitor.referralText', { subscribeUrl });
    html += t(lang, 'monitor.referralHtml', { subscribeUrl });
  }

  const attachments = [];
  if (!error && pdfPath) {
    try {
      const fs = await import('fs');
      if (fs.existsSync(pdfPath)) attachments.push(pdfPath);
    } catch {}
  }

  return await sendEmail({ to: recipientEmail, subject, text, html, attachments });
}

/**
 * One "your check is delayed" notice per subscriber per failure episode, listing every
 * delayed property/entity. Deliberately no technical detail (Jeff, Nov 2026); the
 * technical detail goes to the admin alert (lib/dailyScheduler.js flushFailureNotices).
 */
export async function sendCheckDelayedEmail({ recipientEmail, language, displayNames }) {
  if (!recipientEmail || !displayNames?.length) return false;
  const { t } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const subject = displayNames.length === 1
    ? t(lang, 'checkFailed.subjectOne', { displayName: displayNames[0] })
    : t(lang, 'checkFailed.subjectMany');
  const text = [t(lang, 'checkFailed.intro'), ...displayNames.map(n => `  • ${n}`), '', t(lang, 'checkFailed.outro')].join('\n');
  const html = `<p>${t(lang, 'checkFailed.intro')}</p><ul>${displayNames.map(n => `<li>${esc(n)}</li>`).join('')}</ul><p>${t(lang, 'checkFailed.outro')}</p>`;
  return await sendEmail({ to: recipientEmail, subject, text, html });
}

/**
 * Send one combined update covering every property/entity a subscriber monitors,
 * instead of a separate email per subscription — see lib/dailyScheduler.js's
 * runDailyDigestDispatch, which groups subscriptions by recipient email and calls
 * this once per recipient per dispatch. Works fine for a single item too (the
 * common case today), reading the same as an individual update would.
 * @param {Object} options
 * @param {string} options.recipientEmail
 * @param {'es'|'en'} [options.language]
 * @param {Array<{displayName:string, hasChanges:boolean, isFirstRun:boolean, changeLines:string[], pdfPath:string, previousCheckDate:string}>} options.items
 */
export async function sendDigestEmail({ recipientEmail, language, items }) {
  if (!recipientEmail) {
    console.log('ℹ️  No recipient email for digest email; skipping.');
    return false;
  }
  if (!items || items.length === 0) {
    console.log('ℹ️  No items for digest email; skipping.');
    return false;
  }

  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';

  const count = items.length;
  const changedCount = items.filter(i => i.hasChanges).length;

  // Subject must make it obvious a change triggered the email: name the changed item
  // when there's exactly one, otherwise say how many changed.
  const changedItems = items.filter(i => i.hasChanges);
  const subject = changedCount === 1
    ? t(lang, 'digest.subjectOneChange', { displayName: changedItems[0].displayName })
    : changedCount > 1
      ? t(lang, 'digest.subjectSomeChanges', { changedCount, count })
      : (count === 1 ? t(lang, 'digest.subjectAllClearOne', { displayName: items[0].displayName }) : t(lang, 'digest.subjectAllClear', { count }));
  const anyFirstRun = items.some(i => i.isFirstRun);
  // One item: name it ("We detected a change in Finca 33372") instead of "1 of your 1 properties".
  const one = count === 1 ? { displayName: items[0].displayName } : null;
  const introText = changedCount > 0
    ? (one ? t(lang, 'digest.introOneChangeOne', one) : t(lang, 'digest.introSomeChanges', { changedCount, count }))
    : anyFirstRun
      ? (one ? t(lang, 'digest.introWithNewOne', one) : t(lang, 'digest.introWithNew', { count }))
      : (one ? t(lang, 'digest.introAllClearOne', one) : t(lang, 'digest.introAllClear', { count }));
  const introHtml = `<p>${introText}</p>`;

  const itemTextBlocks = [];
  const itemHtmlBlocks = [];
  // One link for the whole email: every item is managed on the same account page.
  const manageUrl = items.find(i => i.manageUrl)?.manageUrl;
  const manageLabel = t(lang, 'manage.linkLabel');
  const manageText = manageUrl ? `${manageLabel}: ${manageUrl}\n` : '';
  const manageHtml = manageUrl ? `<p><a href="${manageUrl}" style="color:#667eea;font-weight:600;">${manageLabel}</a></p>` : '';
  for (const item of items) {
    if (item.hasChanges) {
      const bulletsText = item.changeLines.map(l => `    • ${l}`).join('\n');
      const bulletsHtml = item.changeLines.map(l => `<li>${l}</li>`).join('');
      itemTextBlocks.push(`${t(lang, 'digest.itemChangeHeader', { displayName: item.displayName })}\n${bulletsText}`);
      itemHtmlBlocks.push(`<div style="border:2px solid #d93025;background:#fdecea;border-radius:8px;padding:12px 16px;margin:12px 0;"><p style="margin:0 0 6px 0;color:#a50e0e;"><strong>${t(lang, 'digest.itemChangeHeader', { displayName: item.displayName })}</strong></p><ul style="margin:0;">${bulletsHtml}</ul></div>`);
    } else if (item.isFirstRun) {
      itemTextBlocks.push(t(lang, 'digest.itemFirstRun', { displayName: item.displayName }));
      itemHtmlBlocks.push(`<p>${t(lang, 'digest.itemFirstRun', { displayName: item.displayName })}</p>`);
    } else {
      const previousDate = formatDateForLang(item.previousCheckDate, lang);
      itemTextBlocks.push(t(lang, 'digest.itemNoChange', { displayName: item.displayName, previousDate }));
      itemHtmlBlocks.push(`<p>${t(lang, 'digest.itemNoChange', { displayName: item.displayName, previousDate })}</p>`);
    }
  }

  const disclaimerText = changedCount > 0 ? t(lang, 'monitor.disclaimerText') : '';
  const disclaimerHtml = changedCount > 0 ? t(lang, 'monitor.disclaimerHtml') : '';

  // Attach the unchanged-item PDF too when there are only 1-2 items (small enough that
  // the reassurance-PDF-on-every-check habit still makes sense); at 3+, only attach for
  // items that actually changed or are a first-ever check, and say so explicitly in the
  // cadence note below — user's explicit call, Sept 2026.
  const attachAllPdfs = count <= 2;

  const subscribeUrl = `${process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000'}/subscribe`;
  const cadenceNote = t(lang, 'digest.cadenceNote', { frequency: t(lang, 'digest.frequencyWeekly') })
    + (attachAllPdfs ? '' : t(lang, 'digest.noAttachmentNote'));

  const text = [introText, '', ...itemTextBlocks, '', disclaimerText, '', manageText, cadenceNote, t(lang, 'monitor.referralText', { subscribeUrl })]
    .filter(Boolean).join('\n');
  const html = [introHtml, ...itemHtmlBlocks, disclaimerHtml, manageHtml, `<p style="color:#777;font-size:12px;">${cadenceNote}</p>`, t(lang, 'monitor.referralHtml', { subscribeUrl })]
    .filter(Boolean).join('');

  const fs = await import('fs');
  const withPdf = items
    .filter(i => (attachAllPdfs || i.hasChanges || i.isFirstRun || i.owedReport) && i.pdfPath && fs.existsSync(i.pdfPath));
  // Changed items' PDFs go in the main email; whatever doesn't fit follows in extra emails.
  const ordered = [...withPdf.filter(i => i.hasChanges), ...withPdf.filter(i => !i.hasChanges)];
  const groups = splitBySize(ordered, i => fs.statSync(i.pdfPath).size, MAX_ATTACHMENT_BYTES)
    .map(group => group.map(i => (i.pdfName ? { path: i.pdfPath, filename: i.pdfName } : i.pdfPath)));

  const sent = await sendEmail({ to: recipientEmail, subject, text, html, attachments: groups[0] || [] });
  for (let n = 1; sent && n < groups.length; n++) {
    const vars = { part: n + 1, total: groups.length };
    const body = t(lang, 'digest.morePdfsBody', vars);
    const ok = await sendEmail({ to: recipientEmail, subject: t(lang, 'digest.morePdfsSubject', vars), text: body, html: `<p>${body}</p>`, attachments: groups[n] });
    if (!ok) console.error(`[Digest] Extra PDFs email ${n + 1}/${groups.length} to ${recipientEmail} failed.`);
  }
  return sent;
}

// Postmark refuses messages over 10 MB, and attachments grow by a third when encoded.
const MAX_ATTACHMENT_BYTES = 6.5 * 1024 * 1024;

/** Splits a list into consecutive groups whose sizes add up to at most `max` each. */
export function splitBySize(list, sizeOf, max) {
  const groups = [];
  let total = 0;
  for (const item of list) {
    const size = sizeOf(item);
    if (!groups.length || total + size > max) { groups.push([]); total = 0; }
    groups[groups.length - 1].push(item);
    total += size;
  }
  return groups;
}

/**
 * Send the one-time welcome email when a subscription first activates — separate
 * from the daily monitoring emails (sendMonitoringUpdateEmail), which start the
 * next day. Not attached to the change-detection pipeline at all.
 * @param {Object} options
 * @param {string} options.recipientEmail
 * @param {string} options.displayName
 * @param {'es'|'en'} [options.language]
 * @param {string} [options.planLabel] - e.g. "$1/month", from lib/stripe.js's PRICING — omitted from the email if not given
 * @param {string} [options.renewalDate] - "YYYY-MM-DD", the subscription's next renewal — omitted if not given
 */
export async function sendWelcomeEmail({ recipientEmail, displayName, manageUrl, language, planLabel, renewalDate, trialStatus, trialEndsAt }) {
  if (!recipientEmail) {
    console.log('ℹ️  No recipient email for welcome email; skipping.');
    return false;
  }

  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const baseUrl = process.env.API_BASE_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
  const subscribeUrl = `${baseUrl}/subscribe`;
  const tosUrl = `${baseUrl}/terminos`;

  const dateVars = {
    planLabel,
    renewalDate: renewalDate ? formatDateForLang(renewalDate, lang) : '—',
    trialEnd: trialEndsAt ? formatDateForLang(trialEndsAt, lang) : '—'
  };
  // Free trial → show when the first charge happens; card already used for a trial →
  // explain why billing started today; otherwise the normal plan/renewal line.
  const detailsKey = trialStatus === 'trialing_nocard' ? 'welcome.trialNoCardDetails'
    : trialStatus === 'trialing' ? 'welcome.trialDetails'
    : trialStatus === 'ended_card_reused' ? 'welcome.trialCardReused'
    : 'welcome.paymentDetails';
  // The no-card trial has no plan yet, but still gets its trial line.
  const showDetails = planLabel || trialStatus === 'trialing_nocard';
  const paymentDetailsText = showDetails ? t(lang, `${detailsKey}Text`, dateVars) : '';
  const paymentDetailsHtml = showDetails ? t(lang, `${detailsKey}Html`, dateVars) : '';

  const manageText = manageUrl ? t(lang, 'manage.welcomeText', { manageUrl }) : '';
  const manageHtml = manageUrl ? t(lang, 'manage.welcomeHtml', { manageUrl }) : '';

  const subject = t(lang, 'welcome.subject', { displayName });
  const text = t(lang, 'welcome.text', { displayName, subscribeUrl, tosUrl, paymentDetails: paymentDetailsText + manageText });
  const html = t(lang, 'welcome.html', { displayName, subscribeUrl, tosUrl, paymentDetailsHtml: paymentDetailsHtml + manageHtml });

  return await sendEmail({ to: recipientEmail, subject, text, html });
}

/**
 * Reminder sent a few days before a free trial ends: when the first charge happens,
 * how much, and the "Manage subscription" link to cancel beforehand at no cost.
 */
export async function sendTrialEndingEmail({ recipientEmail, displayName, language, planLabel, trialEndsAt, manageUrl }) {
  if (!recipientEmail) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const vars = { displayName, planLabel: planLabel || '', trialEnd: formatDateForLang(trialEndsAt, lang), manageUrl: manageUrl || '' };
  return await sendEmail({
    to: recipientEmail,
    subject: t(lang, 'trialEnding.subject', vars),
    text: t(lang, 'trialEnding.text', vars),
    html: t(lang, 'trialEnding.html', vars)
  });
}

/**
 * No-card free trial emails. kind: 'ending5' | 'ending1' (reminders with pay buttons),
 * 'expired' (monitoring stopped; same buttons to reactivate). Each pay button goes
 * straight to Stripe's checkout for that plan.
 */
export async function sendNoCardTrialEmail({ kind, recipientEmail, displayName, language, trialEndsAt, monthlyUrl, annualUrl }) {
  if (!recipientEmail) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const vars = { displayName, trialEnd: formatDateForLang(trialEndsAt, lang), monthlyUrl, annualUrl };
  const buttons = t(lang, 'noCardTrial.buttonsHtml', vars);
  return await sendEmail({
    to: recipientEmail,
    subject: t(lang, `noCardTrial.${kind}Subject`, vars),
    text: t(lang, `noCardTrial.${kind}Text`, vars) + '\n\n' + t(lang, 'noCardTrial.buttonsText', vars) + '\n\n' + t(lang, 'noCardTrial.trustText', vars),
    html: t(lang, `noCardTrial.${kind}Html`, vars) + buttons + `<p style="color:#777;font-size:12px;">${t(lang, 'noCardTrial.trustText', vars)}</p><p>— Atlas Panama</p>`
  });
}

/**
 * ONE trial-ending (or trial-ended) email for a subscriber with several free trials,
 * listing them all with a button to the /keep page (tick which ones to keep, pay once).
 * kind: 'ending5' | 'ending1' | 'expired'.
 */
export async function sendKeepChoiceEmail({ kind, recipientEmail, language, displayNames, trialEndsAt, keepUrl }) {
  if (!recipientEmail || !displayNames?.length || !keepUrl) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const vars = { count: displayNames.length, trialEnd: formatDateForLang(trialEndsAt, lang) };
  const intro = t(lang, `keep.${kind}Intro`, vars);
  const choose = t(lang, kind === 'expired' ? 'keep.expiredChooseText' : 'keep.chooseText', vars);
  const button = t(lang, 'keep.button');
  const trust = t(lang, 'noCardTrial.trustText', {});
  const text = [intro, ...displayNames.map(n => `  • ${n}`), '', choose, '', `${button}: ${keepUrl}`, '', trust].join('\n');
  const html = `<p>${esc(intro).replace(/\n/g, '<br>')}</p><ul>${displayNames.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`
    + `<p>${esc(choose)}</p>`
    + `<p><a href="${keepUrl}" style="display:inline-block;margin:6px 0;padding:12px 20px;background:#667eea;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;">${esc(button)}</a></p>`
    + `<p style="color:#777;font-size:12px;">${esc(trust)}</p><p>— Atlas Panama</p>`;
  return await sendEmail({ to: recipientEmail, subject: t(lang, `keep.${kind}Subject`, vars), text, html });
}

/** One "payment received" email after paying for several subscriptions on the /keep page. */
export async function sendKeepConfirmedEmail({ recipientEmail, language, displayNames, planLabel, firstChargeDate, manageUrl }) {
  if (!recipientEmail || !displayNames?.length) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const vars = { count: displayNames.length, planLabel: planLabel || '', firstCharge: formatDateForLang(firstChargeDate, lang), manageUrl: manageUrl || '' };
  const intro = t(lang, 'keep.confirmedText', vars);
  const charge = t(lang, 'keep.confirmedCharge', vars);
  const text = [intro, ...displayNames.map(n => `  • ${n}`), '', charge].join('\n');
  const html = `<p>${esc(intro)}</p><ul>${displayNames.map(n => `<li>${esc(n)}</li>`).join('')}</ul><p>${esc(charge)}</p><p>— Atlas Panama</p>`;
  return await sendEmail({ to: recipientEmail, subject: t(lang, 'keep.confirmedSubject', vars), text, html });
}

/** "Payment received" after someone on the no-card trial chooses a plan. */
export async function sendTrialConvertedEmail({ recipientEmail, displayName, language, planLabel, firstChargeDate, manageUrl }) {
  if (!recipientEmail) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const vars = { displayName, planLabel: planLabel || '', firstCharge: formatDateForLang(firstChargeDate, lang), manageUrl: manageUrl || '' };
  return await sendEmail({
    to: recipientEmail,
    subject: t(lang, 'trialConverted.subject', vars),
    text: t(lang, 'trialConverted.text', vars),
    html: t(lang, 'trialConverted.html', vars)
  });
}

// ---------------------------------------------------------------- client account page

const escHtml = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const usd = cents => `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;
const buttonHtml = (url, label) => `<p><a href="${escHtml(url)}" style="display:inline-block;margin:6px 0;padding:12px 20px;background:#667eea;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;">${escHtml(label)}</a></p>`;

/** 6-digit login code, plus a button that opens the login page with the code filled in. */
export async function sendLoginCodeEmail({ recipientEmail, language, code, url }) {
  const { t } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const text = `${t(lang, 'account.codeIntro')}\n\n${code}\n\n${t(lang, 'account.codeButton')}: ${url}\n\n${t(lang, 'account.codeOutro')}\n\n— Atlas Panama`;
  const html = `<p>${t(lang, 'account.codeIntro')}</p><p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:12px 0;">${code}</p>`
    + buttonHtml(url, t(lang, 'account.codeButton')) + `<p style="color:#777;font-size:13px;">${t(lang, 'account.codeOutro')}</p><p>— Atlas Panama</p>`;
  return await sendEmail({ to: recipientEmail, subject: t(lang, 'account.codeSubject', { code }), text, html });
}

/** Receipt for a change approved on the account page: what was added or renewed and the new price. */
export async function sendAccountChangedEmail({ recipientEmail, language, names, changes = [], later = null, accountUrl }) {
  if (!recipientEmail || !names?.length) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const per = plan => t(lang, plan === 'annual' ? 'account.perYear' : 'account.perMonth');
  const lines = [];
  for (const c of changes) {
    lines.push(t(lang, 'account.changedPrice', { from: usd(c.fromAmount), to: usd(c.toAmount), per: per(c.plan), count: c.to, date: formatDateForLang(c.nextCharge, lang) }));
    if (c.proration.amount > 0) lines.push(t(lang, `account.proration_${c.proration.when}`, { amount: usd(c.proration.amount) }));
  }
  if (later) lines.push(t(lang, 'account.changedLater', { count: later.count, amount: usd(later.count * later.unit), per: per(later.plan), date: formatDateForLang(later.from, lang) }));
  const intro = t(lang, 'account.changedIntro');
  const text = [intro, ...names.map(n => `  • ${n}`), '', ...lines, '', `${t(lang, 'account.button')}: ${accountUrl}`, '', '— Atlas Panama'].join('\n');
  const html = `<p>${intro}</p><ul>${names.map(n => `<li>${escHtml(n)}</li>`).join('')}</ul>${lines.map(l => `<p>${escHtml(l)}</p>`).join('')}`
    + buttonHtml(accountUrl, t(lang, 'account.button')) + '<p>— Atlas Panama</p>';
  return await sendEmail({ to: recipientEmail, subject: t(lang, 'account.changedSubject'), text, html });
}

/** Confirms a cancellation made on the account page. items: [{ name, until }]. */
export async function sendAccountCancelledEmail({ recipientEmail, language, items, accountUrl }) {
  if (!recipientEmail || !items?.length) return false;
  const { t, formatDateForLang } = await import('./emailTranslations.js');
  const lang = language === 'en' ? 'en' : 'es';
  const lines = items.map(i => i.until
    ? t(lang, 'account.cancelledUntil', { name: i.name, date: formatDateForLang(i.until, lang) })
    : t(lang, 'account.cancelledNow', { name: i.name }));
  const intro = t(lang, 'account.cancelledIntro'), outro = t(lang, 'account.cancelledOutro');
  const text = [intro, ...lines.map(l => `  • ${l}`), '', outro, '', `${t(lang, 'account.button')}: ${accountUrl}`, '', '— Atlas Panama'].join('\n');
  const html = `<p>${intro}</p><ul>${lines.map(l => `<li>${escHtml(l)}</li>`).join('')}</ul><p>${outro}</p>`
    + buttonHtml(accountUrl, t(lang, 'account.button')) + '<p>— Atlas Panama</p>';
  return await sendEmail({ to: recipientEmail, subject: t(lang, 'account.cancelledSubject'), text, html });
}

/**
 * Test email configuration
 */
export async function testEmailConfig() {
  const recipients = (process.env.FINCA_EMAIL_RECIPIENTS || process.env.ALERT_EMAILS || '')
    .split(/[;,]+/)
    .map(s => s.trim())
    .filter(Boolean);

  if (recipients.length === 0) {
    console.log('⚠️  No email recipients configured (FINCA_EMAIL_RECIPIENTS or ALERT_EMAILS)');
    return false;
  }

  const transporter = getTransporter();
  if (!transporter) {
    console.log('⚠️  SMTP not configured. Please set:');
    console.log('   SMTP_HOST (e.g., smtp.gmail.com)');
    console.log('   SMTP_PORT (e.g., 587)');
    console.log('   SMTP_USER (your email)');
    console.log('   SMTP_PASS (your password or app password)');
    console.log('\n💡 For Gmail: Use an App Password, not your regular password!');
    console.log('   Get one at: https://myaccount.google.com/apppasswords');
    return false;
  }

  try {
    await transporter.verify();
    console.log('✅ SMTP connection verified successfully');
    
    // Send test email
    const result = await sendEmail({
      to: recipients,
      subject: 'Test Email from Panama Scraper',
      text: 'This is a test email from the Panama Scraper. If you receive this, email configuration is working correctly.',
      html: '<p>This is a test email from the Panama Scraper.</p><p>If you receive this, email configuration is working correctly.</p>'
    });

    return result;
  } catch (error) {
    console.error('❌ SMTP verification failed:', error.message);
    return false;
  }
}

export default {
  sendEmail,
  sendFincaCompletionEmail,
  sendMainScraperCompletionEmail,
  sendMonitoringUpdateEmail,
  testEmailConfig
};

