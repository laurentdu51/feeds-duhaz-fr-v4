import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { isValidExternalUrl, verifyAuth, isInternalCall, validateCronSecret, safeFetch } from '../_shared/security.ts'

interface RSSItem {
  title: string;
  description: string;
  link: string;
  pubDate: string;
  guid?: string;
  content?: string;
  image?: string;
}

interface RSSFeed {
  title: string;
  description: string;
  items: RSSItem[];
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

// Helper function to extract text content from XML tags
function extractTextContent(xml: string, tagName: string): string {
  const regex = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = xml.match(regex);
  if (match && match[1]) {
    // Remove CDATA wrapper if present and clean HTML tags
    let content = match[1].replace(/<!\[CDATA\[(.*?)\]\]>/s, '$1');
    content = content.replace(/<[^>]*>/g, '').trim();
    return content;
  }
  return '';
}

// Helper function to extract attribute from XML tags
function extractAttribute(xml: string, tagName: string, attributeName: string): string {
  const regex = new RegExp(`<${tagName}[^>]*${attributeName}=["']([^"']*)["'][^>]*>`, 'i');
  const match = xml.match(regex);
  return match ? match[1] : '';
}

// Helper function to extract YouTube video ID from URL
function getYouTubeVideoId(url: string): string | null {
  if (!url) return null;
  
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/.*[?&]v=([a-zA-Z0-9_-]{11})/
  ];
  
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) return match[1];
  }
  
  return null;
}

// Helper function to generate YouTube thumbnail URL
function generateYouTubeThumbnail(videoUrl: string): string | null {
  const videoId = getYouTubeVideoId(videoUrl);
  return videoId ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` : null;
}

// Decode HTML entities that appear inside XML text nodes (&amp; -> &, &#39; -> ', etc.)
function decodeXmlEntities(input: string): string {
  if (!input) return input;
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ecirc: 'ê',
  };
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name] ?? m);
}

// Google News/Alerts feeds wrap every article link in a redirect URL like
// https://www.google.com/url?rct=j&sa=t&url=https://example.com/article&ct=ga&cd=...
// Unwrap it so we store and display the final destination URL directly.
function unwrapGoogleRedirect(rawLink: string): string {
  if (!rawLink) return rawLink;
  const link = decodeXmlEntities(rawLink).trim();
  try {
    const url = new URL(link);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (
      (host === 'google.com' || host === 'news.google.com') &&
      (url.pathname === '/url' || url.pathname === '/link')
    ) {
      const target = url.searchParams.get('url') || url.searchParams.get('q');
      if (target && /^https?:\/\//i.test(target)) {
        // Keep only http(s) targets; return the decoded final URL
        return target;
      }
    }
  } catch {
    // Not a parsable URL - return as-is
  }
  return link;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Authentication: Allow internal calls (cron jobs) OR authenticated users
    const isCronJob = await validateCronSecret(req);
    const isInternal = isInternalCall(req);
    const auth = await verifyAuth(req);
    
    if (!isCronJob && !isInternal && !auth) {
      console.log('Unauthorized access attempt to fetch-rss');
      return new Response(
        JSON.stringify({ error: 'Unauthorized', success: false }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const { feedId, feedUrl } = await req.json()

    // Input validation
    if (!feedId || typeof feedId !== 'string') {
      return new Response(
        JSON.stringify({ error: 'Invalid feed ID', success: false }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!feedUrl || typeof feedUrl !== 'string') {
      return new Response(
        JSON.stringify({ error: 'Invalid feed URL', success: false }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // SSRF Protection: Validate URL
    const urlValidation = isValidExternalUrl(feedUrl);
    if (!urlValidation.valid) {
      console.log(`SSRF blocked: ${feedUrl} - ${urlValidation.error}`);
      return new Response(
        JSON.stringify({ error: urlValidation.error, success: false }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Verify the feed exists in the database (prevents arbitrary URL fetching)
    const { data: feedData, error: feedError } = await supabaseClient
      .from('feeds')
      .select('id, url')
      .eq('id', feedId)
      .single()

    if (feedError || !feedData) {
      console.log(`Feed not found: ${feedId}`);
      return new Response(
        JSON.stringify({ error: 'Feed not found', success: false }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Always fetch the URL registered for this feed, never the caller-supplied one
    const registeredUrl: string = feedData.url;
    if (!registeredUrl || !isValidExternalUrl(registeredUrl).valid) {
      return new Response(
        JSON.stringify({ error: 'Invalid feed URL', success: false }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Fetch RSS content with timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout
    
    let response;
    try {
      response = await safeFetch(registeredUrl, { 
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; RSS Feed Reader/1.0)'
        }
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      throw new Error(`Failed to fetch RSS: ${response.statusText}`)
    }

    const rssText = await response.text()
    
    // Limit content size to prevent memory exhaustion
    if (rssText.length > 5 * 1024 * 1024) { // 5MB limit
      throw new Error('RSS feed content too large');
    }
    
    console.log(`RSS content length: ${rssText.length}`)
    
    // Parse RSS using regex patterns
    const items: RSSItem[] = [];
    
    // Split by item or entry tags
    const itemRegex = /<(item|entry)[^>]*>([\s\S]*?)<\/\1>/gi;
    let itemMatch;
    
    while ((itemMatch = itemRegex.exec(rssText)) !== null) {
      const itemXml = itemMatch[0];
      
      // Decode entities first, then strip markup, so "&lt;b&gt;Commercy&lt;/b&gt;" becomes "Commercy"
      const rawTitle = extractTextContent(itemXml, 'title');
      const title = decodeXmlEntities(rawTitle).replace(/<[^>]*>/g, '').trim();
      const description = extractTextContent(itemXml, 'description') || 
                         extractTextContent(itemXml, 'summary') ||
                         extractTextContent(itemXml, 'content');
      
      let link = extractTextContent(itemXml, 'link');
      if (!link) {
        // Try to get link from href attribute
        link = extractAttribute(itemXml, 'link', 'href');
      }
      // Unwrap Google redirect links to the final destination URL
      link = unwrapGoogleRedirect(link);
      
      const pubDate = extractTextContent(itemXml, 'pubDate') || 
                     extractTextContent(itemXml, 'published') ||
                     extractTextContent(itemXml, 'updated');
      
      const guid = extractTextContent(itemXml, 'guid') || 
                  extractTextContent(itemXml, 'id') || 
                  link;
      
      // Try to extract image from enclosure or content
      let image = extractAttribute(itemXml, 'enclosure', 'url');
      if (!image && description) {
        const imgMatch = description.match(/src=["']([^"']*\.(jpg|jpeg|png|gif|webp))[^"']*/i);
        if (imgMatch) {
          image = imgMatch[1];
        }
      }
      
      // Generate YouTube thumbnail if this is a YouTube link and no image found
      if (!image && link) {
        const youtubeImage = generateYouTubeThumbnail(link);
        if (youtubeImage) {
          image = youtubeImage;
        }
      }

      if (title && guid) {
        items.push({
          title,
          description: description || '',
          link: link || '',
          pubDate: pubDate || new Date().toISOString(),
          guid,
          image: image || '',
          content: description || ''
        });
      }
    }

    console.log(`Parsed ${items.length} items from RSS feed`)

    // Save articles to database
    const now = new Date().toISOString();

    // First, get existing article GUIDs for this feed to avoid full rewrites
    const { data: existingArticles, error: existingError } = await supabaseClient
      .from('articles')
      .select('guid')
      .eq('feed_id', feedId)

    if (existingError) throw existingError;
    const existingGuids = new Set((existingArticles || []).map((a: { guid: string | null }) => a.guid))

    // A publisher may repeat a GUID within the same RSS document.
    const uniqueItems = Array.from(new Map(items.map(item => [item.guid, item])).values());
    const newItems = uniqueItems.filter(item => !existingGuids.has(item.guid))
    const existingItems = uniqueItems.filter(item => existingGuids.has(item.guid))

    console.log(`New articles: ${newItems.length}, existing: ${existingItems.length}`)

    // Only update last_seen_at for existing articles (no content rewrite = less I/O)
    if (existingItems.length > 0) {
      const { error: updateError } = await supabaseClient
        .from('articles')
        .update({ last_seen_at: now })
        .eq('feed_id', feedId)
        .in('guid', existingItems.map(i => i.guid).filter(Boolean))

      if (updateError) {
        console.error('Error updating last_seen_at:', updateError)
      }
    }

    // Insert only new articles
    const articlesToInsert = newItems.map(item => {
      const wordCount = (item.description || '').split(' ').length
      const readTime = Math.max(1, Math.ceil(wordCount / 200))

      let publishedAt: string;
      try {
        publishedAt = item.pubDate ? new Date(item.pubDate).toISOString() : new Date().toISOString();
      } catch {
        publishedAt = new Date().toISOString();
      }

      return {
        feed_id: feedId,
        title: item.title,
        description: item.description,
        content: item.content || item.description,
        url: item.link || null,
        image_url: item.image || null,
        published_at: publishedAt,
        guid: item.guid,
        read_time: readTime,
        last_seen_at: now
      }
    })

    console.log(`Preparing to insert ${articlesToInsert.length} new articles`)

    // The pre-read cannot prevent races with another refresh. Let the unique
    // constraint arbitrate, without overwriting content or failing the batch.
    let insertedCount = 0;
    if (articlesToInsert.length > 0) {
      const { data: insertedArticles, error: insertError } = await supabaseClient
        .from('articles')
        .upsert(articlesToInsert, { onConflict: 'feed_id,guid', ignoreDuplicates: true })
        .select('guid')

      if (insertError) {
        console.error('Error inserting articles:', insertError)
        throw insertError
      }
      insertedCount = insertedArticles?.length ?? 0;
      const insertedGuids = new Set((insertedArticles || []).map((a: { guid: string }) => a.guid));
      const racedGuids = articlesToInsert
        .filter(article => !insertedGuids.has(article.guid ?? ''))
        .map(article => article.guid);
      if (racedGuids.length > 0) {
        const { error: seenError } = await supabaseClient.from('articles')
          .update({ last_seen_at: now }).eq('feed_id', feedId).in('guid', racedGuids);
        if (seenError) throw seenError;
      }
    }

    // Get current article count for this feed
    const { count: currentArticleCount, error: countError } = await supabaseClient
      .from('articles')
      .select('*', { count: 'exact', head: true })
      .eq('feed_id', feedId)

    if (countError) {
      console.error('Error counting articles:', countError)
    }

    // Update feed's last_fetched_at and article_count
    const { error: feedUpdateError } = await supabaseClient
      .from('feeds')
      .update({ 
        last_fetched_at: new Date().toISOString(),
        status: 'active',
        article_count: currentArticleCount || 0
      })
      .eq('id', feedId)

    if (feedUpdateError) {
      console.error('Error updating feed:', feedUpdateError)
      throw feedUpdateError
    }

    const totalProcessed = newItems.length + existingItems.length
    const updatedCount = totalProcessed - insertedCount;
    console.log(`Feed ${feedId}: ${insertedCount} new articles inserted, ${updatedCount} existing updated`)

    return new Response(
      JSON.stringify({ 
        success: true, 
        articlesProcessed: totalProcessed,
        newArticles: insertedCount,
        updatedArticles: updatedCount
      }),
      { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
      }
    )

  } catch (error: any) {
    console.error('Error in fetch-rss function:', error)
    return new Response(
      JSON.stringify({ 
        error: 'An error occurred while fetching the feed',
        success: false 
      }),
      { 
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    )
  }
})
