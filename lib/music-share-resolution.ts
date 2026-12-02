import { findBestMatch, type UnifiedSearchResult } from "./music-service";
import type { MusicTrack } from "./music-storage";
export function selectSharedSong(results: UnifiedSearchResult[], title: string, artist?: string) {
 const normalize=(value:string)=>value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,"");
 const t=normalize(title),a=artist?normalize(artist):"";
 return results.find(item=>normalize(item.title)===t&&(!a||normalize(item.artist).includes(a)||a.includes(normalize(item.artist))))
  || results.find(item=>normalize(item.title).includes(t)&&(!a||normalize(item.artist).includes(a)))||null;
}
export async function resolveSharedSong(title:string,artist?:string):Promise<MusicTrack|null>{
 const match=await findBestMatch(title,artist);if(!match)return null;
 if(match.localTrack){const track=match.localTrack;return {...track,coverUrl:track.coverUrl?.startsWith("blob:")?undefined:track.coverUrl};}
 const song=match.neteaseResult;if(!song)return null;
 return {id:`netease_${song.id}`,title:song.name,artist:song.artists,album:song.album,duration:song.duration/1000,coverUrl:song.coverUrl,liked:false,addedAt:new Date().toISOString()};
}