import https from 'https';
import http from 'http';
import { JobListing, JobRequirements } from '../types';
import { parseLocationQuery, isJobLocationMatch, CITY_MAP } from './locationService';

function cleanHtml(raw: string): string {
  if (!raw) return '';
  const decoded = raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
  return decoded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractSkills(text: string): { essential: string[]; preferred: string[] } {
  const catalog = [
    'Python', 'JavaScript', 'TypeScript', 'React', 'Node.js', 'Java', 'C++',
    'C#', 'SQL', 'PostgreSQL', 'MySQL', 'MongoDB', 'AWS', 'Azure', 'GCP',
    'Docker', 'Kubernetes', 'Git', 'REST APIs', 'FastAPI', 'Django', 'Flask',
    'HTML5', 'CSS3', 'Linux', 'GraphQL', 'Redis', 'CI/CD', 'Machine Learning'
  ];
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (const sk of catalog) {
    const escaped = sk.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
    if (regex.test(lower)) {
      found.push(sk);
    }
  }
  return {
    essential: found.slice(0, 5).length ? found.slice(0, 5) : ['Software Engineering', 'Problem Solving'],
    preferred: found.slice(5, 10)
  };
}

function fetchJson(url: string, headers: Record<string, string> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.9',
          ...headers
        },
        timeout: 8000
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return fetchJson(res.headers.location, headers).then(resolve).catch(reject);
        }
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e: any) {
            reject(new Error(`JSON Parse error: ${e.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
  });
}

export interface JobSearchOptions {
  role?: string;
  location?: string;
  workMode?: string;
  experienceLevel?: string;
  page?: number;
  limit?: number;
  requestId?: string;
  resumeLocation?: string;
  resumeRole?: string;
  resumeWorkMode?: string;
}

export interface JobSearchResult {
  jobs: JobListing[];
  warnings: string[];
}

const ADZUNA_COUNTRY_MAP: Record<string, string> = {
  IN: 'in',
  US: 'us',
  GB: 'gb',
  CA: 'ca',
  AU: 'au',
  DE: 'de',
  FR: 'fr',
  NL: 'nl'
};

const ADZUNA_CURRENCY_MAP: Record<string, string> = {
  in: '₹',
  us: '$',
  gb: '£',
  ca: 'CA$',
  au: 'A$',
  de: '€',
  fr: '€',
  nl: '€'
};

// Verified public Greenhouse boards with active Bengaluru/India and global tech hiring (no API key required)
const GREENHOUSE_BOARDS: { slug: string; company: string }[] = [
  { slug: 'okta', company: 'Okta' },
  { slug: 'stripe', company: 'Stripe' },
  { slug: 'rubrik', company: 'Rubrik' },
  { slug: 'databricks', company: 'Databricks' },
  { slug: 'mongodb', company: 'MongoDB' },
  { slug: 'gitlab', company: 'GitLab' },
  { slug: 'datadog', company: 'Datadog' },
  { slug: 'elastic', company: 'Elastic' },
  { slug: 'figma', company: 'Figma' },
  { slug: 'twilio', company: 'Twilio' }
];

interface GreenhouseCachedJob {
  id: string;
  board: string;
  title: string;
  company: string;
  location: string;
  applyUrl: string;
  updatedAt: string;
}

const GREENHOUSE_CACHE_TTL_MS = 10 * 60 * 1000;
const greenhouseBoardCache = new Map<string, { fetchedAt: number; jobs: GreenhouseCachedJob[] }>();

function matchesRoleTokens(text: string, role?: string): boolean {
  if (!role || !role.trim()) return true;
  const rawTokens = role.toLowerCase().split(/[\s,&/]+/).filter(t => t.length > 2);
  if (!rawTokens.length) return true;
  const expanded = new Set<string>(rawTokens);
  for (const t of rawTokens) {
    // Allow "engineering" (e.g. "Computer Science & Engineering Student") to match "engineer" titles
    if (t.endsWith('ing') && t.length >= 8) {
      expanded.add(t.slice(0, -3));
    }
  }
  const lower = text.toLowerCase();
  return Array.from(expanded).some(t => lower.includes(t));
}

function inferExperienceLevel(fullText: string): 'Internship' | 'Entry-level' | 'Junior' | 'Mid-level' {
  if (fullText.includes('intern')) return 'Internship';
  if (fullText.includes('junior') || fullText.includes('associate') || fullText.includes('entry level') || fullText.includes('fresher')) return 'Junior';
  if (fullText.includes('senior') || fullText.includes('staff') || fullText.includes('principal') || fullText.includes('lead') || fullText.includes('mid')) return 'Mid-level';
  return 'Entry-level';
}

/**
 * Searches real-world job postings directly from authorized public providers:
 * - Greenhouse (Verified employer boards with live Bengaluru/India & global roles; no API key required)
 * - Adzuna (Optional India/Bengaluru, US, UK, Global search when ADZUNA_APP_ID & ADZUNA_APP_KEY are set)
 * - The Muse (US, Tech, Global corporate with location endpoints)
 * - Remotive, Jobicy, Himalayas, RemoteOK (Free no-key remote feeds with geographic eligibility checks)
 * - Arbeitnow (European, Hybrid, and Remote tech vacancies)
 *
 * Enforces strict geographic matching using locationService and surfaces provider errors via warnings.
 */
export async function searchRealWorldJobsWithMeta(options: JobSearchOptions): Promise<JobSearchResult> {
  const { role, location, workMode, experienceLevel, page = 1, limit = 20, requestId = `req_${Date.now()}`, resumeLocation, resumeRole, resumeWorkMode } = options;
  const results: JobListing[] = [];
  const warnings: string[] = [];
  const seenKeys = new Set<string>();

  const addWarning = (msg: string) => {
    if (!warnings.includes(msg)) {
      warnings.push(msg);
    }
  };

  const locCriteria = parseLocationQuery(location);

  let greenhouseRawCount = 0;
  let greenhouseFilteredCount = 0;
  let adzunaRawCount = 0;
  let adzunaFilteredCount = 0;
  let museRawCount = 0;
  let museFilteredCount = 0;
  let remotiveRawCount = 0;
  let remotiveFilteredCount = 0;
  let jobicyRawCount = 0;
  let jobicyFilteredCount = 0;
  let himalayasRawCount = 0;
  let himalayasFilteredCount = 0;
  let remoteOkRawCount = 0;
  let remoteOkFilteredCount = 0;
  let arbeitnowRawCount = 0;
  let arbeitnowFilteredCount = 0;

  // Rule A: Missing, ambiguous, or unrecognized location returns honest 0 vacancies
  if (locCriteria.isUnrecognized) {
    console.info(`[JobSearchTelemetry][${requestId}] Unrecognized location "${location}". Returning 0 vacancies.`);
    return { jobs: [], warnings: [] };
  }

  // Determine provider query parameters based on canonical location
  let museLocationParam = '';
  if (locCriteria.city) {
    const cityKey = locCriteria.city.toLowerCase();
    const cityEntry = CITY_MAP[cityKey] || Object.values(CITY_MAP).find(c => c.city.toLowerCase() === cityKey);
    if (cityEntry?.museQuery) {
      museLocationParam = `&location=${encodeURIComponent(cityEntry.museQuery)}`;
    } else if (locCriteria.countryCode === 'IN') {
      museLocationParam = `&location=${encodeURIComponent(locCriteria.city + ', India')}`;
    } else if (locCriteria.countryCode === 'US') {
      museLocationParam = `&location=${encodeURIComponent(locCriteria.city + ', ' + (locCriteria.state || 'CA'))}`;
    } else {
      museLocationParam = `&location=${encodeURIComponent(locCriteria.city + (locCriteria.countryName ? ', ' + locCriteria.countryName : ''))}`;
    }
  } else if (locCriteria.countryName && locCriteria.countryCode) {
    museLocationParam = `&location=${encodeURIComponent(locCriteria.countryName)}`;
  } else if (locCriteria.isRemoteOnly) {
    museLocationParam = `&location=${encodeURIComponent('Flexible / Remote')}`;
  }

  // Run external searches concurrently
  const [greenhouseRes, adzunaRes, museRes, remotiveRes, jobicyRes, himalayasRes, remoteOkRes, arbeitnowRes] = await Promise.allSettled([
    // 0a. Greenhouse (Free, no API key, verified direct employer boards with live Bengaluru/India & global roles)
    (async () => {
      const now = Date.now();
      let failedBoards = 0;
      const matched: GreenhouseCachedJob[] = [];

      const boardResults = await Promise.allSettled(
        GREENHOUSE_BOARDS.map(async ({ slug, company }) => {
          const cached = greenhouseBoardCache.get(slug);
          let boardJobs: GreenhouseCachedJob[];
          if (cached && now - cached.fetchedAt < GREENHOUSE_CACHE_TTL_MS) {
            boardJobs = cached.jobs;
          } else {
            const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
            const data = await fetchJson(url);
            const raw = Array.isArray(data?.jobs) ? data.jobs : [];
            boardJobs = raw.map((item: any) => ({
              id: String(item.id),
              board: slug,
              title: String(item.title || ''),
              company: item.company_name || company,
              location: item.location?.name || '',
              applyUrl: item.absolute_url || '',
              updatedAt: item.updated_at || item.first_published || new Date().toISOString()
            }));
            greenhouseBoardCache.set(slug, { fetchedAt: now, jobs: boardJobs });
          }
          return boardJobs;
        })
      );

      for (let i = 0; i < boardResults.length; i++) {
        const res = boardResults[i];
        if (res.status === 'rejected') {
          failedBoards++;
          console.warn(`[JobSearchTelemetry][${requestId}] Greenhouse board "${GREENHOUSE_BOARDS[i].slug}" failed (${res.reason?.message || res.reason}).`);
          continue;
        }
        const boardJobs = res.value;
        greenhouseRawCount += boardJobs.length;

        for (const job of boardJobs) {
          if (!job.location) continue;
          const locLower = job.location.toLowerCase();
          const isJobRemote = locLower.includes('remote') || locLower.includes('anywhere') || locLower.includes('flexible');

          const { isMatch } = isJobLocationMatch(job.location, isJobRemote, locCriteria, [job.location], workMode);
          if (!isMatch) continue;

          if (!matchesRoleTokens(`${job.title} ${job.company}`, role)) continue;

          let detectedMode: 'Remote' | 'Hybrid' | 'On-site' = isJobRemote ? 'Remote' : 'On-site';
          if (locLower.includes('hybrid')) detectedMode = 'Hybrid';
          if (workMode && workMode !== 'All' && detectedMode !== workMode) continue;

          const detectedExp = inferExperienceLevel(job.title.toLowerCase());
          if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

          matched.push(job);
        }
      }

      if (failedBoards === GREENHOUSE_BOARDS.length) {
        addWarning('Greenhouse job boards could not be reached from this server.');
      }

      // Enrich only the top matched subset with individual job details (lightweight ~5KB each)
      const toEnrich = matched.slice(0, Math.min(limit, 20));
      const enriched = await Promise.all(
        toEnrich.map(async (job): Promise<JobListing> => {
          let desc = `${job.title} at ${job.company} (${job.location}).`;
          let detectedMode: 'Remote' | 'Hybrid' | 'On-site' = job.location.toLowerCase().includes('remote')
            ? 'Remote'
            : job.location.toLowerCase().includes('hybrid')
              ? 'Hybrid'
              : 'On-site';
          let detectedExp = inferExperienceLevel(job.title.toLowerCase());
          try {
            const detail = await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${job.board}/jobs/${job.id}`);
            if (detail?.content) {
              const cleaned = cleanHtml(detail.content);
              if (cleaned) desc = cleaned;
            }
            const fullLower = `${job.title} ${desc} ${job.location}`.toLowerCase();
            if (fullLower.includes('hybrid') && detectedMode === 'On-site') {
              detectedMode = 'Hybrid';
            }
            detectedExp = inferExperienceLevel(fullLower);
          } catch {
            // Keep lightweight listing metadata if detail request fails
          }

          const skills = extractSkills(`${job.title} ${desc}`);
          const { eligibility } = isJobLocationMatch(
            job.location,
            detectedMode === 'Remote',
            locCriteria,
            [job.location],
            workMode
          );
          const constraints = [`Verified Location: ${job.location}`];
          if (eligibility) constraints.push(`Geographic Eligibility: ${eligibility}`);

          return {
            id: `greenhouse_${job.board}_${job.id}`,
            source: 'Greenhouse',
            sourceJobId: job.id,
            title: job.title,
            company: job.company,
            location: job.location,
            workMode: detectedMode,
            experienceLevel: detectedExp,
            salaryRange: 'Competitive / Level-based',
            description: desc.slice(0, 1000) + (desc.length > 1000 ? '...' : ''),
            requirements: {
              essentialSkills: skills.essential,
              preferredSkills: skills.preferred,
              constraints,
              minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
            },
            postedAt: job.updatedAt,
            applyUrl: job.applyUrl,
            verified: true
          };
        })
      );

      // Re-apply workMode/experienceLevel strictly after enrichment
      const finalOut = enriched.filter(job => {
        if (workMode && workMode !== 'All' && job.workMode !== workMode) return false;
        if (experienceLevel && experienceLevel !== 'All' && job.experienceLevel !== experienceLevel) return false;
        return true;
      });
      greenhouseFilteredCount = finalOut.length;
      return finalOut;
    })(),

    // 0b. Adzuna (Optional server-friendly live API for India/Bengaluru, US, UK, etc.)
    (async () => {
      const appId = (process.env.ADZUNA_APP_ID || '').trim();
      const appKey = (process.env.ADZUNA_APP_KEY || '').trim();
      const adzunaCountry = locCriteria.countryCode ? ADZUNA_COUNTRY_MAP[locCriteria.countryCode] : undefined;

      if (!adzunaCountry) {
        return [];
      }

      if (!appId || !appKey) {
        console.info(`[JobSearchTelemetry][${requestId}] Adzuna not configured (optional); skipping.`);
        return [];
      }

      const params = new URLSearchParams({
        app_id: appId,
        app_key: appKey,
        results_per_page: String(Math.min(limit, 50)),
        'content-type': 'application/json'
      });
      if (role && role.trim()) {
        params.set('what', role.trim());
      }
      if (locCriteria.city) {
        params.set('where', locCriteria.city);
      }

      const adzunaUrl = `https://api.adzuna.com/v1/api/jobs/${adzunaCountry}/search/${Math.max(1, page)}?${params.toString()}`;
      try {
        const data = await fetchJson(adzunaUrl);
        const jobs = data.results || [];
        adzunaRawCount += jobs.length;
        const out: JobListing[] = [];

        for (const item of jobs) {
          const title = cleanHtml(item.title || 'Software Engineer');
          const company = item.company?.display_name || 'Confidential Employer';
          const rawLoc = item.location || {};
          const rawArea: string[] = Array.isArray(rawLoc.area) ? rawLoc.area : [];
          const locStr = rawLoc.display_name || rawArea.join(', ') || locCriteria.city || locCriteria.countryName || '';
          const desc = cleanHtml(item.description || '');
          const fullText = `${title} ${desc} ${locStr}`.toLowerCase();

          const isJobRemote =
            locStr.toLowerCase().includes('remote') ||
            fullText.includes('work from home') ||
            /\bwfh\b/.test(fullText) ||
            fullText.includes('remote');

          let detectedMode: 'Remote' | 'Hybrid' | 'On-site' = 'On-site';
          if (fullText.includes('hybrid')) {
            detectedMode = 'Hybrid';
          } else if (isJobRemote) {
            detectedMode = 'Remote';
          }

          const { isMatch, eligibility } = isJobLocationMatch(
            locStr,
            detectedMode === 'Remote',
            locCriteria,
            [locStr, ...rawArea],
            workMode
          );
          if (!isMatch) continue;

          if (workMode && workMode !== 'All' && detectedMode !== workMode) continue;

          let detectedExp: 'Internship' | 'Entry-level' | 'Junior' | 'Mid-level' = 'Entry-level';
          if (fullText.includes('intern')) detectedExp = 'Internship';
          else if (fullText.includes('junior') || fullText.includes('associate') || fullText.includes('entry level') || fullText.includes('fresher')) detectedExp = 'Junior';
          else if (fullText.includes('senior') || fullText.includes('lead') || fullText.includes('principal') || fullText.includes('mid')) detectedExp = 'Mid-level';

          if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

          const currency = ADZUNA_CURRENCY_MAP[adzunaCountry] || '$';
          const salMin = item.salary_min;
          const salMax = item.salary_max;
          let salaryRange = 'Competitive / Dependent on experience';
          if (salMin && salMax) {
            salaryRange = `${currency}${Math.round(salMin).toLocaleString('en-US')} - ${currency}${Math.round(salMax).toLocaleString('en-US')} / year`;
          } else if (salMin) {
            salaryRange = `From ${currency}${Math.round(salMin).toLocaleString('en-US')} / year`;
          }

          const skills = extractSkills(`${title} ${desc}`);
          const constraints = [`Verified Location: ${locStr}`];
          if (eligibility) constraints.push(`Geographic Eligibility: ${eligibility}`);

          out.push({
            id: `adzuna_${item.id}`,
            source: 'Adzuna',
            sourceJobId: String(item.id),
            title,
            company,
            location: locStr,
            workMode: detectedMode,
            experienceLevel: detectedExp,
            salaryRange,
            description: desc.slice(0, 1000) + (desc.length > 1000 ? '...' : ''),
            requirements: {
              essentialSkills: skills.essential,
              preferredSkills: skills.preferred,
              constraints,
              minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
            },
            postedAt: item.created || new Date().toISOString(),
            applyUrl: item.redirect_url || `https://www.adzuna.com/details/${item.id}`,
            verified: true
          });
        }

        adzunaFilteredCount = out.length;
        return out;
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        if (errMsg.includes('HTTP 401') || errMsg.includes('HTTP 403')) {
          const msg = `Adzuna authentication failed (${errMsg}). Verify ADZUNA_APP_ID and ADZUNA_APP_KEY.`;
          console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
          addWarning(msg);
        } else {
          const msg = `Adzuna request failed (${errMsg}).`;
          console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
          addWarning(msg);
        }
        return [];
      }
    })(),

    // 1. The Muse (US, India, UK, Global corporate)
    (async () => {
      const urlsToTry = [
        `https://www.themuse.com/api/public/jobs?category=Software+Engineering&page=0${museLocationParam}`
      ];
      if (locCriteria.countryCode === 'IN' && !museLocationParam.includes('Bangalore')) {
        urlsToTry.push('https://www.themuse.com/api/public/jobs?category=Software+Engineering&page=0&location=Bangalore%2C%20India');
      }

      const out: JobListing[] = [];
      for (const museUrl of urlsToTry) {
        try {
          const data = await fetchJson(museUrl);
          const jobs = data.results || [];
          museRawCount += jobs.length;

          for (const item of jobs) {
            const title = item.name || '';
            const company = item.company?.name || 'Company';
            const locs = (item.locations || []).map((l: any) => l.name);
            const locStr = locs.join(', ') || 'Flexible / Remote';
            const desc = cleanHtml(item.contents || '');
            const fullText = `${title} ${desc} ${locStr}`.toLowerCase();

            // Role filtering
            if (role && role.trim()) {
              const tokens = role.toLowerCase().split(/[\s,&/]+/).filter(t => t.length > 2);
              if (tokens.length && !tokens.some(t => fullText.includes(t))) continue;
            }

            const isJobRemote = locStr.toLowerCase().includes('remote') || locStr.toLowerCase().includes('flexible');

            // Location filtering using Location Engine
            const { isMatch, eligibility } = isJobLocationMatch(locStr, isJobRemote, locCriteria, locs, workMode);
            if (!isMatch) continue;

            let detectedMode: 'Remote' | 'Hybrid' | 'On-site' = 'On-site';
            if (isJobRemote) {
              detectedMode = 'Remote';
            } else if (fullText.includes('hybrid')) {
              detectedMode = 'Hybrid';
            }

            if (workMode && workMode !== 'All' && detectedMode !== workMode) continue;

            let detectedExp: 'Internship' | 'Entry-level' | 'Junior' | 'Mid-level' = 'Entry-level';
            const levels = (item.levels || []).map((l: any) => l.name?.toLowerCase() || '');
            if (levels.some((l: string) => l.includes('intern'))) detectedExp = 'Internship';
            else if (levels.some((l: string) => l.includes('entry'))) detectedExp = 'Entry-level';
            else if (levels.some((l: string) => l.includes('mid'))) detectedExp = 'Junior';
            else if (levels.some((l: string) => l.includes('senior'))) detectedExp = 'Mid-level';

            if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

            const skills = extractSkills(`${title} ${desc}`);
            const applyUrl = item.refs?.landing_page || `https://www.themuse.com/job/redirect/${item.id}`;

            const constraints = [`Verified Location: ${locStr}`];
            if (eligibility) constraints.push(`Geographic Eligibility: ${eligibility}`);

            out.push({
              id: `themuse_${item.id}`,
              source: 'The Muse',
              sourceJobId: String(item.id),
              title,
              company,
              location: locStr,
              workMode: detectedMode,
              experienceLevel: detectedExp,
              salaryRange: 'Competitive / Level-based',
              description: desc.slice(0, 1000) + '...',
              requirements: {
                essentialSkills: skills.essential,
                preferredSkills: skills.preferred,
                constraints,
                minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
              },
              postedAt: item.publication_date || new Date().toISOString(),
              applyUrl,
              verified: true
            });
          }
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          const warning = errMsg.includes('HTTP 403')
            ? 'The Muse returned HTTP 403 (blocked by bot/Cloudflare challenge from this server). Listings from The Muse could not be loaded.'
            : `The Muse request failed (${errMsg}).`;
          console.warn(`[JobSearchTelemetry][${requestId}] ${warning} URL: ${museUrl}`);
          addWarning(warning);
        }
      }
      museFilteredCount = out.length;
      return out;
    })(),

    // 2. Remotive (Remote vacancies with explicit candidate geographic eligibility)
    (async () => {
      // If candidate is searching for on-site positions, or specifically searching for a city on-site, skip general remote feed
      if (workMode === 'On-site') return [];
      if (locCriteria.isSpecificCity && workMode !== 'Remote') return [];

      const tokens = role ? role.toLowerCase().split(/[\s,&/]+/).filter(t => t.length > 2) : [];
      const searchParam = tokens.length ? `&search=${encodeURIComponent(tokens[0])}` : '';
      const remotiveUrl = `https://remotive.com/api/remote-jobs?category=software-dev&limit=40${searchParam}`;
      const data = await fetchJson(remotiveUrl);
      const jobs = data.jobs || [];
      remotiveRawCount += jobs.length;
      const out: JobListing[] = [];

      for (const item of jobs) {
        const title = item.title || '';
        const company = item.company_name || 'Tech Company';
        const candReqLoc = item.candidate_required_location || 'Worldwide';
        const desc = cleanHtml(item.description || '');
        const fullText = `${title} ${desc} ${(item.tags || []).join(' ')}`.toLowerCase();

        if (tokens.length && !tokens.some(t => fullText.includes(t))) continue;

        // Verify remote eligibility for candidate's location criteria
        const { isMatch, eligibility } = isJobLocationMatch(`Remote (${candReqLoc})`, true, locCriteria, [candReqLoc], workMode);
        if (!isMatch) continue;

        let detectedExp: 'Internship' | 'Entry-level' | 'Junior' | 'Mid-level' = 'Entry-level';
        if (fullText.includes('intern')) detectedExp = 'Internship';
        else if (fullText.includes('junior') || fullText.includes('associate')) detectedExp = 'Junior';
        else if (fullText.includes('senior') || fullText.includes('lead')) detectedExp = 'Mid-level';

        if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

        const tags = (item.tags || []).map((t: string) => t.trim());
        const essentialSkills = tags.slice(0, 5).length ? tags.slice(0, 5) : ['Software Engineering', 'Problem Solving'];
        const prefSkills = tags.slice(5, 10);

        out.push({
          id: `remotive_${item.id}`,
          source: 'Remotive',
          sourceJobId: String(item.id),
          title,
          company,
          location: `Remote (${candReqLoc})`,
          workMode: 'Remote',
          experienceLevel: detectedExp,
          salaryRange: item.salary || 'Competitive / Disclosed upon interview',
          description: desc.slice(0, 1000) + '...',
          requirements: {
            essentialSkills,
            preferredSkills: prefSkills,
            constraints: [`Geographic Eligibility: ${candReqLoc}`],
            minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
          },
          postedAt: item.publication_date || new Date().toISOString(),
          applyUrl: item.url || '',
          verified: true
        });
      }
      remotiveFilteredCount = out.length;
      return out;
    })(),

    // 2b. Jobicy (Free, no API key remote job feed with geographic eligibility)
    (async () => {
      if (workMode === 'On-site') return [];
      if (locCriteria.isSpecificCity && workMode !== 'Remote') return [];

      const data = await fetchJson('https://jobicy.com/api/v2/remote-jobs?count=50');
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      jobicyRawCount += jobs.length;
      const out: JobListing[] = [];

      for (const item of jobs) {
        const title = cleanHtml(item.jobTitle || '');
        const company = item.companyName || 'Company';
        const geo = String(item.jobGeo || '').trim();
        if (!geo) continue;
        const desc = cleanHtml(item.jobDescription || item.jobExcerpt || '');
        const fullText = `${title} ${desc}`.toLowerCase();

        if (!matchesRoleTokens(fullText, role)) continue;

        const { isMatch, eligibility } = isJobLocationMatch(`Remote (${geo})`, true, locCriteria, [geo], workMode);
        if (!isMatch) continue;

        const levelLower = String(item.jobLevel || '').toLowerCase();
        const detectedExp = levelLower.includes('intern')
          ? 'Internship'
          : levelLower.includes('entry') || levelLower.includes('junior')
            ? 'Junior'
            : inferExperienceLevel(`${levelLower} ${fullText}`);

        if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

        const skills = extractSkills(`${title} ${desc}`);
        const salaryRange = item.annualSalaryMin && item.annualSalaryMax
          ? `${item.salaryCurrency || '$'}${Number(item.annualSalaryMin).toLocaleString('en-US')} - ${item.salaryCurrency || '$'}${Number(item.annualSalaryMax).toLocaleString('en-US')} / year`
          : 'Competitive / Disclosed upon interview';

        out.push({
          id: `jobicy_${item.id}`,
          source: 'Jobicy',
          sourceJobId: String(item.id),
          title,
          company,
          location: `Remote (${geo})`,
          workMode: 'Remote',
          experienceLevel: detectedExp,
          salaryRange,
          description: desc.slice(0, 1000) + (desc.length > 1000 ? '...' : ''),
          requirements: {
            essentialSkills: skills.essential,
            preferredSkills: skills.preferred,
            constraints: [`Geographic Eligibility: ${eligibility || geo}`],
            minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
          },
          postedAt: item.pubDate || new Date().toISOString(),
          applyUrl: item.url || '',
          verified: true
        });
      }
      jobicyFilteredCount = out.length;
      return out;
    })(),

    // 2c. Himalayas (Free, no API key remote job feed with locationRestrictions)
    (async () => {
      if (workMode === 'On-site') return [];
      if (locCriteria.isSpecificCity && workMode !== 'Remote') return [];

      const data = await fetchJson('https://himalayas.app/jobs/api?limit=50');
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      himalayasRawCount += jobs.length;
      const out: JobListing[] = [];

      for (const item of jobs) {
        const title = cleanHtml(item.title || '');
        const company = item.companyName || 'Company';
        const restrictions: string[] = Array.isArray(item.locationRestrictions)
          ? item.locationRestrictions.map((r: any) => String(r || '').trim()).filter(Boolean)
          : [];
        const locLabel = restrictions.length ? restrictions.join(', ') : 'Worldwide';
        const desc = cleanHtml(item.description || item.excerpt || '');
        const fullText = `${title} ${desc}`.toLowerCase();

        if (!matchesRoleTokens(fullText, role)) continue;

        const { isMatch, eligibility } = isJobLocationMatch(`Remote (${locLabel})`, true, locCriteria, [locLabel, ...restrictions], workMode);
        if (!isMatch) continue;

        const seniority = Array.isArray(item.seniority) ? item.seniority.join(' ').toLowerCase() : '';
        const detectedExp = inferExperienceLevel(`${seniority} ${fullText}`);
        if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

        const skills = extractSkills(`${title} ${desc}`);
        const salaryRange = item.minSalary && item.maxSalary
          ? `${item.currency || '$'}${Number(item.minSalary).toLocaleString('en-US')} - ${item.currency || '$'}${Number(item.maxSalary).toLocaleString('en-US')} / year`
          : 'Competitive / Disclosed upon interview';

        out.push({
          id: `himalayas_${String(item.guid || item.title || '').replace(/[^a-zA-Z0-9]/g, '').slice(-24)}`,
          source: 'Himalayas',
          sourceJobId: String(item.guid || item.applicationLink || ''),
          title,
          company,
          location: `Remote (${locLabel})`,
          workMode: 'Remote',
          experienceLevel: detectedExp,
          salaryRange,
          description: desc.slice(0, 1000) + (desc.length > 1000 ? '...' : ''),
          requirements: {
            essentialSkills: skills.essential,
            preferredSkills: skills.preferred,
            constraints: [`Geographic Eligibility: ${eligibility || locLabel}`],
            minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
          },
          postedAt: item.pubDate ? new Date(item.pubDate * 1000).toISOString() : new Date().toISOString(),
          applyUrl: item.applicationLink || item.guid || '',
          verified: true
        });
      }
      himalayasFilteredCount = out.length;
      return out;
    })(),

    // 2d. RemoteOK (Free, no API key remote job feed; index 0 is metadata)
    (async () => {
      if (workMode === 'On-site') return [];
      if (locCriteria.isSpecificCity && workMode !== 'Remote') return [];

      const data = await fetchJson('https://remoteok.com/api');
      const jobs = Array.isArray(data) ? data.slice(1) : [];
      remoteOkRawCount += jobs.length;
      const out: JobListing[] = [];

      for (const item of jobs) {
        const title = cleanHtml(item.position || item.title || '');
        const company = item.company || 'Company';
        const locStr = String(item.location || '').trim();
        // Rule A: Skip RemoteOK listings with missing location restriction to avoid misrepresenting eligibility
        if (!locStr) continue;
        const desc = cleanHtml(item.description || '');
        const tags = Array.isArray(item.tags) ? item.tags.map((t: any) => String(t).trim()).filter(Boolean) : [];
        const fullText = `${title} ${desc} ${tags.join(' ')}`.toLowerCase();

        if (!matchesRoleTokens(fullText, role)) continue;

        const { isMatch, eligibility } = isJobLocationMatch(`Remote (${locStr})`, true, locCriteria, [locStr], workMode);
        if (!isMatch) continue;

        const detectedExp = inferExperienceLevel(fullText);
        if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

        const essentialSkills = tags.slice(0, 5).length ? tags.slice(0, 5) : extractSkills(`${title} ${desc}`).essential;
        const prefSkills = tags.slice(5, 10);
        const salaryRange = item.salary_min && item.salary_max
          ? `$${Number(item.salary_min).toLocaleString('en-US')} - $${Number(item.salary_max).toLocaleString('en-US')} / year`
          : 'Competitive / Disclosed upon interview';

        out.push({
          id: `remoteok_${item.id}`,
          source: 'RemoteOK',
          sourceJobId: String(item.id),
          title,
          company,
          location: `Remote (${locStr})`,
          workMode: 'Remote',
          experienceLevel: detectedExp,
          salaryRange,
          description: desc.slice(0, 1000) + (desc.length > 1000 ? '...' : ''),
          requirements: {
            essentialSkills,
            preferredSkills: prefSkills,
            constraints: [`Geographic Eligibility: ${eligibility || locStr}`],
            minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
          },
          postedAt: item.date || new Date().toISOString(),
          applyUrl: item.url || item.apply_url || '',
          verified: true
        });
      }
      remoteOkFilteredCount = out.length;
      return out;
    })(),

    // 3. Arbeitnow (European on-site / German / EU remote vacancies)
    (async () => {
      // If candidate is specifically in India or US and not searching globally, skip Arbeitnow
      if (locCriteria.countryCode === 'IN' || locCriteria.countryCode === 'US') {
        return [];
      }
      if (locCriteria.isSpecificCity && locCriteria.countryCode !== 'DE') {
        return [];
      }

      const url = 'https://www.arbeitnow.com/api/job-board-api';
      const data = await fetchJson(url);
      const jobs = data.data || [];
      arbeitnowRawCount += jobs.length;
      const out: JobListing[] = [];

      for (const item of jobs) {
        const title = item.title || '';
        const company = item.company_name || 'Tech Company';
        const locStr = item.location || 'Remote';
        const isRemote = Boolean(item.remote);
        const desc = cleanHtml(item.description || '');
        const tags = (item.tags || []).join(' ');
        const fullText = `${title} ${desc} ${locStr} ${tags}`.toLowerCase();

        if (role && role.trim()) {
          const tokens = role.toLowerCase().split(/[\s,&/]+/).filter(t => t.length > 2);
          if (tokens.length && !tokens.some(t => fullText.includes(t))) continue;
        }

        const { isMatch, eligibility } = isJobLocationMatch(locStr, isRemote, locCriteria, [locStr], workMode);
        if (!isMatch) continue;

        let detectedMode: 'Remote' | 'Hybrid' | 'On-site' = isRemote ? 'Remote' : 'On-site';
        if (fullText.includes('hybrid') || locStr.toLowerCase().includes('hybrid')) {
          detectedMode = 'Hybrid';
        }

        if (workMode && workMode !== 'All' && detectedMode !== workMode) continue;

        let detectedExp: 'Internship' | 'Entry-level' | 'Junior' | 'Mid-level' = 'Entry-level';
        if (fullText.includes('intern')) detectedExp = 'Internship';
        else if (fullText.includes('junior') || fullText.includes('associate')) detectedExp = 'Junior';
        else if (fullText.includes('senior') || fullText.includes('lead')) detectedExp = 'Mid-level';

        if (experienceLevel && experienceLevel !== 'All' && detectedExp !== experienceLevel) continue;

        const skills = extractSkills(`${title} ${desc}`);
        out.push({
          id: `arbeitnow_${(item.slug || '').slice(-24)}`,
          source: 'Arbeitnow',
          sourceJobId: String(item.slug || item.id || ''),
          title,
          company,
          location: isRemote && !locStr.toLowerCase().includes('remote') ? `Remote (${locStr})` : locStr,
          workMode: detectedMode,
          experienceLevel: detectedExp,
          salaryRange: 'Competitive / Disclosed upon interview',
          description: desc.slice(0, 1000) + '...',
          requirements: {
            essentialSkills: skills.essential,
            preferredSkills: skills.preferred,
            constraints: [`Verified Location: ${locStr}`],
            minYearsExperience: detectedExp === 'Internship' || detectedExp === 'Entry-level' ? 0 : 1
          },
          postedAt: item.created_at ? new Date(item.created_at * 1000).toISOString() : new Date().toISOString(),
          applyUrl: item.url || '',
          verified: true
        });
      }
      arbeitnowFilteredCount = out.length;
      return out;
    })()
  ]);

  const candidates: JobListing[][] = [];
  if (greenhouseRes.status === 'fulfilled') candidates.push(greenhouseRes.value);
  else {
    const msg = `Greenhouse request failed (${greenhouseRes.reason?.message || greenhouseRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (adzunaRes.status === 'fulfilled') candidates.push(adzunaRes.value);
  else {
    const msg = `Adzuna request failed (${adzunaRes.reason?.message || adzunaRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (museRes.status === 'fulfilled') candidates.push(museRes.value);
  else {
    const msg = `The Muse request failed (${museRes.reason?.message || museRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (remotiveRes.status === 'fulfilled') candidates.push(remotiveRes.value);
  else {
    const msg = `Remotive request failed (${remotiveRes.reason?.message || remotiveRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (jobicyRes.status === 'fulfilled') candidates.push(jobicyRes.value);
  else {
    const msg = `Jobicy request failed (${jobicyRes.reason?.message || jobicyRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (himalayasRes.status === 'fulfilled') candidates.push(himalayasRes.value);
  else {
    const msg = `Himalayas request failed (${himalayasRes.reason?.message || himalayasRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (remoteOkRes.status === 'fulfilled') candidates.push(remoteOkRes.value);
  else {
    const msg = `RemoteOK request failed (${remoteOkRes.reason?.message || remoteOkRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }
  if (arbeitnowRes.status === 'fulfilled') candidates.push(arbeitnowRes.value);
  else {
    const msg = `Arbeitnow request failed (${arbeitnowRes.reason?.message || arbeitnowRes.reason}).`;
    console.warn(`[JobSearchTelemetry][${requestId}] ${msg}`);
    addWarning(msg);
  }

  // Group and sort: local / on-site matches first, then verified eligible remote matches
  const localListings: JobListing[] = [];
  const remoteListings: JobListing[] = [];

  for (const jobList of candidates) {
    for (const job of jobList) {
      const key = `${job.title.trim().toLowerCase()}::${job.company.trim().toLowerCase()}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        if (job.workMode === 'Remote') {
          remoteListings.push(job);
        } else {
          localListings.push(job);
        }
      }
    }
  }

  // Prioritize local location-specific matches first, followed by eligible remote positions
  results.push(...localListings);
  results.push(...remoteListings);

  const finalResults = results.slice(0, limit);

  console.info(`[JobSearchTelemetry][${requestId}] Confirmed Resume Location: "${resumeLocation || 'None'}", Target Role: "${resumeRole || 'None'}", Work Preference: "${resumeWorkMode || 'All'}"`);
  console.info(`[JobSearchTelemetry][${requestId}] API Parameters: role="${role || ''}", location="${location || ''}", workMode="${workMode || 'All'}", expLevel="${experienceLevel || 'All'}", limit=${limit}`);
  console.info(`[JobSearchTelemetry][${requestId}] Provider Raw Counts: Greenhouse=${greenhouseRawCount}, Adzuna=${adzunaRawCount}, The Muse=${museRawCount}, Remotive=${remotiveRawCount}, Jobicy=${jobicyRawCount}, Himalayas=${himalayasRawCount}, RemoteOK=${remoteOkRawCount}, Arbeitnow=${arbeitnowRawCount}`);
  console.info(`[JobSearchTelemetry][${requestId}] Location Filtered Counts: Greenhouse=${greenhouseFilteredCount}, Adzuna=${adzunaFilteredCount}, The Muse=${museFilteredCount}, Remotive=${remotiveFilteredCount}, Jobicy=${jobicyFilteredCount}, Himalayas=${himalayasFilteredCount}, RemoteOK=${remoteOkFilteredCount}, Arbeitnow=${arbeitnowFilteredCount}`);
  if (warnings.length > 0) {
    console.warn(`[JobSearchTelemetry][${requestId}] Provider Warnings: ${warnings.join(' | ')}`);
  }
  console.info(`[JobSearchTelemetry][${requestId}] Final Displayed Results: ${finalResults.length}`);

  return { jobs: finalResults, warnings };
}

export async function searchRealWorldJobs(options: JobSearchOptions): Promise<JobListing[]> {
  const { jobs } = await searchRealWorldJobsWithMeta(options);
  return jobs;
}
