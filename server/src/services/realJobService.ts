import https from 'https';
import http from 'http';
import { JobListing, JobRequirements } from '../types';
import { parseLocationQuery, isJobLocationMatch, CITY_MAP } from './locationService';

function cleanHtml(raw: string): string {
  if (!raw) return '';
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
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

/**
 * Searches real-world job postings directly from authorized public providers:
 * - Adzuna (India/Bengaluru, US, UK, Global location-based search; requires ADZUNA_APP_ID & ADZUNA_APP_KEY)
 * - The Muse (US, Tech, Global corporate with location endpoints)
 * - Remotive (Remote software engineering with geographic candidate eligibility)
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

  let adzunaRawCount = 0;
  let adzunaFilteredCount = 0;
  let museRawCount = 0;
  let museFilteredCount = 0;
  let remotiveRawCount = 0;
  let remotiveFilteredCount = 0;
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
  const [adzunaRes, museRes, remotiveRes, arbeitnowRes] = await Promise.allSettled([
    // 0. Adzuna (Server-friendly live API for India/Bengaluru, US, UK, etc.)
    (async () => {
      const appId = (process.env.ADZUNA_APP_ID || '').trim();
      const appKey = (process.env.ADZUNA_APP_KEY || '').trim();
      const adzunaCountry = locCriteria.countryCode ? ADZUNA_COUNTRY_MAP[locCriteria.countryCode] : undefined;

      if (!adzunaCountry) {
        return [];
      }

      if (!appId || !appKey) {
        const msg = 'Adzuna is not configured (set ADZUNA_APP_ID and ADZUNA_APP_KEY for live city-level listings).';
        console.info(`[JobSearchTelemetry][${requestId}] ${msg}`);
        if (locCriteria.countryCode === 'IN' || locCriteria.countryCode === 'US') {
          addWarning(msg);
        }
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
  console.info(`[JobSearchTelemetry][${requestId}] Provider Raw Counts: Adzuna=${adzunaRawCount}, The Muse=${museRawCount}, Remotive=${remotiveRawCount}, Arbeitnow=${arbeitnowRawCount}`);
  console.info(`[JobSearchTelemetry][${requestId}] Location Filtered Counts: Adzuna=${adzunaFilteredCount}, The Muse=${museFilteredCount}, Remotive=${remotiveFilteredCount}, Arbeitnow=${arbeitnowFilteredCount}`);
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
