// ============================================================================
// File: src/client/js/pages/LegalPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Public, sign-in-free Privacy Policy and Terms of Service. Google's
//          OAuth consent screen requires a reachable privacy policy URL, and
//          the Play Store listing asks for the same page.
// ============================================================================

// Replace this with a real, monitored mailbox before submitting the app for
// Google OAuth review or a Play Store listing.
const CONTACT_EMAIL = 'support@cobuy.in';
const ISSUES_URL = 'https://github.com/dhhhhruv/CoBuy/issues';
const LAST_UPDATED = '29 November 2026';

function section(title, body) {
  return `
    <section class="legal-section">
      <h2>${title}</h2>
      ${body}
    </section>
  `;
}

function layout({ title, intro, sections }) {
  return `
    <div class="container legal-doc">
      <a href="#/auth" class="legal-back">&larr; Back to CoBuy</a>
      <h1>${title}</h1>
      <p class="legal-updated">Last updated: ${LAST_UPDATED}</p>
      ${intro ? `<p class="legal-intro">${intro}</p>` : ''}
      ${sections.join('')}
      ${section(
        'Contact',
        `<p>
          Questions about this page? Email
          <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> or open an issue at
          <a href="${ISSUES_URL}" target="_blank" rel="noopener">github.com/dhhhhruv/CoBuy</a>.
        </p>`
      )}
      <p class="legal-footer-links">
        <a href="#/privacy">Privacy Policy</a>
        <span aria-hidden="true">·</span>
        <a href="#/terms">Terms of Service</a>
        <span aria-hidden="true">·</span>
        <a href="#/account-deletion">Delete your account</a>
      </p>
    </div>
  `;
}

export function renderPrivacyPage() {
  const sections = [
    section(
      'Who we are',
      `<p>
        CoBuy is a business-to-business group-buying platform. Cloud kitchens pool
        their demand for wholesale ingredients, and suppliers open pools against
        their catalogue. CoBuy is operated in India and is intended for business
        use only.
      </p>`
    ),
    section(
      'What we collect',
      `<ul>
        <li><strong>Account details</strong> — username, email address, your role
          (cloud kitchen or supplier), and a password stored only as a bcrypt hash.
          If you sign in with Google, we store your Google account identifier
          instead of a password.</li>
        <li><strong>Business profile</strong> — business name, address text and the
          map coordinates you pick for delivery and pool-radius matching.</li>
        <li><strong>Activity</strong> — the pools you join or open, quantities and
          amounts you pledge, your orders, delivery status, and the UPI reference
          (UTR) you enter when you say you have paid.</li>
        <li><strong>Technical data</strong> — standard request logs the server keeps
          to operate and secure the service.</li>
      </ul>`
    ),
    section(
      'Signing in with Google',
      `<p>
        Google sign-in requests the <code>openid</code>, <code>email</code> and
        <code>profile</code> scopes. We receive your name, your verified email
        address and your Google account identifier. We do not receive your Google
        password, and we cannot read your Gmail, Drive, Contacts or Calendar.
      </p>
      <p>
        CoBuy's use of information received from Google APIs adheres to the
        <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener">Google API Services User Data Policy</a>,
        including the Limited Use requirements. We do not use Google user data for
        advertising, we do not sell it, and we do not share it with third parties
        except as needed to run the service described here.
      </p>`
    ),
    section(
      'How we use it',
      `<ul>
        <li>To create and secure your account, and to sign you in.</li>
        <li>To match kitchens with pools near them, and suppliers with demand.</li>
        <li>To record pledges, orders, payments and deliveries between the two sides
          of a pool.</li>
        <li>To prevent abuse — for example, stopping one payment reference being
          used to settle more than one order.</li>
      </ul>`
    ),
    section(
      'What we do not do',
      `<p>
        We do not take card or bank credentials: UPI payments are made in your own
        UPI app, and we only store the reference number you type in. We do not sell
        your data, and the app contains no advertising or third-party analytics
        trackers.
      </p>`
    ),
    section(
      'Who can see your information',
      `<ul>
        <li>You can see your own profile, orders and payment references.</li>
        <li>The supplier running a pool can see the orders placed on that pool,
          including your business name, quantity and UTR.</li>
        <li>Other kitchens in the same pool can see the business name and quantity
          contributed to that pool — that is how a pool's progress is shown. They
          cannot see your email, address or payment reference.</li>
        <li>Nobody outside CoBuy receives your data, except where the law requires it.</li>
      </ul>`
    ),
    section(
      'Storage and security',
      `<p>
        Data is stored in a MySQL database and served over HTTPS in production.
        Passwords are hashed with bcrypt. Session tokens are short-lived JWTs kept
        in your browser's local storage and sent only to the CoBuy API. No system
        is perfectly secure, but we take reasonable technical steps to protect
        your data.
      </p>`
    ),
    section(
      'Keeping and deleting your data',
      `<p>
        We keep your data while your account exists. You can delete your account
        yourself at any time on the
        <a href="#/account-deletion">Delete your account</a> page — it works
        without the app installed and without being signed in, and it needs only
        your account email and password.
      </p>
      <p>
        Deletion erases your email address, username and password, ends every
        session, and removes the identifying details of your business profile. A
        supplier's active pools, and a kitchen's pledges still awaiting payment,
        have to be closed or settled first so other businesses are not left in
        limbo; the page tells you what to clear.
      </p>
      <p>
        Pledges, orders, delivery updates and payment references are kept in
        de-identified form, because the other side of each pool relies on them for
        accounting and disputes. If you cannot use the page, write to
        <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and we will delete
        the account for you.
      </p>`
    ),
    section(
      'Cookies and local storage',
      `<p>
        CoBuy sets no advertising cookies. Your browser stores your sign-in token
        and your light/dark theme preference. Clearing site data signs you out.
      </p>`
    ),
    section(
      'Children',
      `<p>
        CoBuy is a business tool for people aged 18 and over. We do not knowingly
        collect data from children.
      </p>`
    ),
    section(
      'Changes to this policy',
      `<p>
        If this policy changes materially we will update the date at the top of
        this page and, where appropriate, tell you in the app.
      </p>`
    )
  ];

  return layout({
    title: 'Privacy Policy',
    intro:
      'This page explains what CoBuy collects, why, and what you can do about it. It covers both the website and any CoBuy mobile app, which loads the same service.',
    sections
  });
}

export function renderTermsPage() {
  const sections = [
    section(
      'What CoBuy is',
      `<p>
        CoBuy lets cloud kitchens combine their orders so they can buy wholesale
        ingredients at pool pricing, and lets suppliers publish catalogues and open
        buying pools with a minimum order quantity (MOQ).
      </p>
      <p>
        CoBuy is a platform, not a shop. The sale of goods is between the kitchen
        and the supplier. We do not own, store, inspect or deliver the goods.
      </p>`
    ),
    section(
      'Using the service',
      `<p>
        You must be at least 18 and acting for a registered business. You are
        responsible for the accuracy of your business details, delivery address and
        contact information, and for keeping your login secure. Do not share your
        account.
      </p>`
    ),
    section(
      'Pools, pledges and MOQ',
      `<p>
        A pledge is a commitment to buy that quantity if the pool reaches its MOQ
        before it closes. If a pool does not reach its MOQ by its deadline it
        expires and no money is owed. Prices and MOQs are set by the supplier.
      </p>`
    ),
    section(
      'Payments',
      `<p>
        Payments are made directly between the kitchen and the supplier using UPI.
        CoBuy does not process payments, hold funds, or act as a payment
        intermediary, and it never asks for card or bank credentials.
      </p>
      <p>
        When a kitchen pays, it records the UPI reference (UTR) in CoBuy. The
        supplier checks that the money arrived and marks the order paid; only then
        can goods be dispatched. A refund or reversal is arranged directly with the
        supplier. CoBuy does not issue refunds.
      </p>`
    ),
    section(
      'Delivery',
      `<p>
        The supplier is responsible for delivering what was ordered, and for the
        condition and legality of the goods. Timelines shown in CoBuy are set by the
        supplier. Report a problem with a delivery to the supplier and, if it is
        not resolved, to us.
      </p>`
    ),
    section(
      'Acceptable use',
      `<p>
        Do not use CoBuy to post false business details, place pledges you do not
        intend to honour, submit a payment reference that is not yours, attempt to
        access another business's data, or interfere with the service.
      </p>`
    ),
    section(
      'Availability',
      `<p>
        We aim to keep CoBuy running but we do not promise uninterrupted service.
        Features may change, and maintenance may take the service offline briefly.
      </p>`
    ),
    section(
      'Liability',
      `<p>
        To the extent the law allows, CoBuy is not liable for losses arising from
        goods supplied by a supplier, from a kitchen's failure to pay, or from
        indirect or consequential loss. Nothing here limits rights you have under
        Indian consumer or contract law that cannot be excluded.
      </p>`
    ),
    section(
      'Content and ownership',
      `<p>
        The CoBuy name, interface and code belong to their respective owners. The
        catalogue content and prices you publish remain yours, and you grant us the
        licence needed to display them to other users of the platform.
      </p>`
    ),
    section(
      'Governing law',
      `<p>
        These terms are governed by the laws of India, and disputes are subject to
        the jurisdiction of Indian courts.
      </p>`
    )
  ];

  return layout({
    title: 'Terms of Service',
    intro:
      'These terms apply when you use CoBuy as a cloud kitchen or as a supplier. By creating an account you accept them.',
    sections
  });
}
