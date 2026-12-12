import '../core/env'
import { isNullOrUndefined, stringify } from '../core/env'
import { ToastType } from '../core/enum'
import { config } from '../core/config'
import { unlimitedFetch } from '../core/extension'
import { createLogger } from '../core/log'
import { db } from '../core/db'
import { getAuth, refreshToken } from './auth'

const log = createLogger('Video')
import { apiUrl } from '../context/site'

/** 保留 GM 请求的完整认证头，仅在网页 fetch 模式下适配浏览器 CORS 限制。 */
async function getVideoInfoHeaders(usePageFetch: boolean): Promise<HeadersInit> {
    const headers = await getAuth()
    if (!usePageFetch) return headers

    const pageHeaders = new Headers(headers)
    // API 的 CORS 预检不允许此自定义头；仅网页请求移除，GM 请求仍保留。
    pageHeaders.delete('Cooike')
    return pageHeaders
}

/** 评论分页和嵌套回复沿用视频详情的传输方式，避免同一解析流程混用请求上下文。 */
async function getCommentData(id: string, usePageFetch: boolean, commentID?: string, page: number = 0): Promise<Iwara.IPage<Iwara.Comment>> {
    const query = new URLSearchParams({ page: String(page) })
    if (!isNullOrUndefined(commentID) && !commentID.isEmpty()) query.set('parent', commentID)
    return (
        await (
            await unlimitedFetch(
                apiUrl(`/video/${id}/comments`, query),
                { headers: await getVideoInfoHeaders(usePageFetch) },
                { usePageFetch }
            )
        ).json()
    ) as Iwara.IPage<Iwara.Comment>
}
async function getCommentDatas(id: string, usePageFetch: boolean, commentID?: string): Promise<Iwara.Comment[]> {
    let comments: Iwara.Comment[] = []
    let base = await getCommentData(id, usePageFetch, commentID)
    comments.push(...base.results)
    for (let page = 1; page < Math.ceil(base.count / base.limit); page++) {
        comments.push(...(await getCommentData(id, usePageFetch, commentID, page)).results)
    }
    let replies: Iwara.Comment[] = []
    for (let index = 0; index < comments.length; index++) {
        const comment = comments[index]
        if (comment.numReplies > 0) {
            replies.push(...(await getCommentDatas(id, usePageFetch, comment.id)))
        }
    }
    comments.push(...replies)
    return comments
}

export async function parseVideoInfo(info: VideoInfo): Promise<FullVideoInfo | PartialVideoInfo | FailVideoInfo> {
    let ID: string = info.ID
    let Type: VideoInfoType = info.Type
    let RAW: Iwara.Video | undefined = info.RAW
    // 详情、分页和递归回复请求使用同一传输模式。
    const usePageFetch = config.usePageFetchForVideoInfo
    try {
        switch (info.Type) {
            case 'cache':
                RAW = info.RAW
                ID = RAW.id
                Type = 'partial'
                break
            case 'init':
            case 'fail':
            case 'partial':
            case 'full':
                log.debug('try parse full source')
                let sourceResult = (await (
                    await unlimitedFetch(
                        apiUrl(`/video/${info.ID}`),
                        {
                            headers: await getVideoInfoHeaders(usePageFetch)
                        },
                        {
                            usePageFetch,
                            retry: true,
                            maxRetries: 3,
                            failStatus: [403, 404],
                            retryDelay: 1000,
                            onRetry: async () => {
                                await refreshToken()
                            },
                            onFail: async (response) => {
                                log.debug(`${response.url} Fail, response: ${await response.clone().text()}`)
                            }
                        }
                    )
                ).json()) as Iwara.IResult
                if (isNullOrUndefined(sourceResult.id)) {
                    Type = 'fail'
                    const Msg = sourceResult.message ?? stringify(sourceResult)
                    // 失败以返回值表达，调用方（feature 层）负责提示
                    log.warn(`parse video failed [${ID}]: ${Msg}`)
                    return {
                        ID,
                        Type,
                        RAW,
                        Msg
                    }
                }
                RAW = sourceResult as Iwara.Video
                ID = RAW.id
                Type = 'full'
                break
            default:
                Type = 'fail'
                return {
                    ID,
                    Type,
                    RAW,
                    Msg: 'Unknown type'
                }
        }
    } catch (error) {
        log.warn(`parse video error [${ID}]:`, error)
        Type = 'fail'
        return {
            ID,
            Type,
            RAW,
            Msg: stringify(error)
        }
    }

    let FileName: string
    let Size: number
    let External: boolean
    let ExternalUrl: string | undefined
    let Description: string | undefined
    let DownloadQuality: string
    let DownloadUrl: string
    let Comments: string
    let UploadTime: number
    let Title: string
    let Tags: Iwara.Tag[]
    let Liked: boolean
    let Alias: string
    let Author: string
    let AuthorID: string
    let Private: boolean
    let Unlisted: boolean
    let Following: boolean
    let Friend: boolean

    UploadTime = new Date(RAW.createdAt ?? 0).getTime()
    Title = RAW.title
    Tags = RAW.tags
    Liked = RAW.liked
    Alias = RAW.user.name
    Author = RAW.user.username
    AuthorID = RAW.user.id
    Private = RAW.private
    Unlisted = RAW.unlisted

    External = !isNullOrUndefined(RAW.embedUrl) && !RAW.embedUrl.isEmpty()
    ExternalUrl = RAW.embedUrl ?? undefined

    if (External) {
        Type = 'fail'
        return {
            Type,
            RAW,
            ID,
            Alias,
            Author,
            AuthorID,
            Private,
            UploadTime,
            Title,
            Tags,
            Liked,
            External,
            ExternalUrl,
            Description,
            Unlisted,
            Msg: 'external Video'
        }
    }

    try {
        switch (Type) {
            case 'full':
                Following = RAW.user.following
                Friend = RAW.user.friend

                if (Following) {
                    await db.putFollow(RAW.user)
                } else {
                    await db.deleteFollow(AuthorID)
                }

                if (Friend) {
                    await db.putFriend(RAW.user)
                } else {
                    await db.deleteFriend(AuthorID)
                }

                Description = RAW.body ?? undefined
                FileName = RAW.file.name
                Size = RAW.file.size
                // 拉取文件源列表并按配置优先级降序排序（优先级缺失的源视作 0）
                const sourceResponse = await unlimitedFetch(RAW.fileUrl, { headers: await getAuth(RAW.fileUrl) })
                const VideoFileSource = ((await sourceResponse.json()) as Iwara.Source[]).sort((a, b) => (!isNullOrUndefined(config.priority[b.name]) ? config.priority[b.name] : 0) - (!isNullOrUndefined(config.priority[a.name]) ? config.priority[a.name] : 0))
                if (isNullOrUndefined(VideoFileSource) || !(VideoFileSource instanceof Array) || VideoFileSource.length < 1) throw new Error('No available video source')
                DownloadQuality = config.checkPriority ? config.downloadPriority : VideoFileSource[0].name
                let fileList = VideoFileSource.filter((x) => x.name === DownloadQuality)
                if (!fileList.any()) throw new Error('No video source matches the priority')

                let Source = fileList[Math.floor(Math.random() * fileList.length)].src.download
                if (isNullOrUndefined(Source) || Source.isEmpty()) throw new Error('Video source not available')

                DownloadUrl = decodeURIComponent(`https:${Source}`)

                log.debug('try parse all comment')
                Comments = JSON.stringify(await getCommentDatas(ID, usePageFetch)).normalize('NFKC')

                return {
                    Type,
                    RAW,
                    ID,
                    Alias,
                    Author,
                    AuthorID,
                    Private,
                    UploadTime,
                    Title,
                    Tags,
                    Liked,
                    External,
                    FileName,
                    DownloadQuality,
                    ExternalUrl,
                    Description,
                    Comments,
                    DownloadUrl,
                    Size,
                    Following,
                    Unlisted,
                    Friend
                }
            case 'partial':
                return {
                    Type,
                    RAW,
                    ID,
                    Alias,
                    Author,
                    AuthorID,
                    UploadTime,
                    Title,
                    Tags,
                    Liked,
                    External,
                    ExternalUrl,
                    Unlisted,
                    Private
                }
            default:
                Type = 'fail'
                return {
                    Type,
                    RAW,
                    ID,
                    Alias,
                    Author,
                    AuthorID,
                    Private,
                    UploadTime,
                    Title,
                    Tags,
                    Liked,
                    External,
                    ExternalUrl,
                    Description,
                    Unlisted,
                    Msg: 'Unknown type'
                }
        }
    } catch (error) {
        Type = 'fail'
        const Msg = stringify(error)
        log.warn(`parse video fields error [${ID}]:`, error)
        return {
            Type,
            RAW,
            ID,
            Alias,
            Author,
            AuthorID,
            Private,
            UploadTime,
            Title,
            Tags,
            Liked,
            External,
            ExternalUrl,
            Description,
            Unlisted,
            Msg
        }
    }
}

/**
 * 计算 VideoInfo 的信息完整度分数
 * 排序依据（从高到低）：full > partial > cache > init > fail
 * @param {VideoInfo} info - 视频信息对象
 * @returns {number} 完整度分数
 */
export function getVideoInfoCompleteness(info: VideoInfo): number {
    switch (info.Type) {
        case 'full':
            return 5
        case 'partial':
            return 4
        case 'fail':
            return 3
        case 'cache':
            return 2
        case 'init':
            return 1
    }
}

/**
 * 从两个 VideoInfo 中返回信息更完整的那一个
 * 适用于同一直视频的不同版本（如缓存 vs 完整解析后）择优保留
 * @param {VideoInfo} a - 版本 A
 * @param {VideoInfo} b - 版本 B
 * @returns {VideoInfo} 信息更完整的 VideoInfo
 * @throws {Error} 如果 ID 不同则抛出异常
 */
export function getMoreCompleteVideoInfo(a: VideoInfo, b: VideoInfo): VideoInfo {
    if (a.ID !== b.ID) throw new Error(`VideoInfo ID mismatch: "${a.ID}" vs "${b.ID}"`)
    const completenessA = getVideoInfoCompleteness(a)
    const completenessB = getVideoInfoCompleteness(b)
    return completenessB > completenessA ? b : a
}
