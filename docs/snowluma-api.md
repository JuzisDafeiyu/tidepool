# SnowLuma 接口清单（本地快照）

> 自动生成，请勿手改。生成命令：`npm run api:sync`
> 来源：`D:/A大肥鱼/robot/SnowLuma/index.mjs`（版本对齐当前运行实例）
> 在线文档：https://snowluma.github.io/zh/docs/api
> 生成时间：2026-10-21 12:24:23　动作总数：200
>
> **注意**：生成脚本 `scripts/snowluma-api.mjs` 里还写着旧栈路径（会输出 / 写入 `src/onebot/`），重跑 `api:sync` 前先改脚本，否则会把已删的 `src/` 又写回来。

## 一、调用约定

| 项目 | 值 |
| --- | --- |
| 协议 | OneBot v11（动作名与 HTTP 路径一致） |
| 连接 | 正向 WebSocket `ws://127.0.0.1:3001/`；HTTP `http://127.0.0.1:3000/<动作名>`。**本机实际连接地址以 `.env` 的 `ONEBOT_WS_URL` 为准（现为 `ws://127.0.0.1:3001`）；HTTP 3000 这套我们没用** |
| 鉴权 | `Authorization: Bearer <token>` 或 `?access_token=<token>` |
| 请求 | `{ action, params, echo }`，本机器人按 `echo` 匹配响应 |
| 应答 | `{ status, retcode, data, message, wording }`，只有 `retcode === 0` 算成功 |

## 二、本机器人用到的接口

**`xi-plugins/xi-onebot/index.js`** 目前只会调用下面 5 个，其余接口为备查（需要新能力时从这里查名字，再用 `callApi` 调用）。

| 接口 | 参数 | 用途 |
| --- | --- | --- |
| `send_group_msg` | `group_id, message, auto_escape?` | 发群消息；message 为消息段数组 |
| `send_private_msg` | `user_id, message, group_id?, auto_escape?` | 发私聊消息；group_id 仅临时会话用 |
| `delete_msg` | `message_id` | 撤回消息 |
| `get_group_member_info` | `group_id, user_id, no_cache?` | 查群成员信息（名片 / 角色 / 入群时间） |
| `group_poke` | `group_id, user_id` | 群内戳一戳 |

## 三、接口一览

### 扩展（装扮 / 收藏 / Ark / 点赞 / SSO 等）（extended.ts，115 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `_del_group_notice` | — | 删除群公告（fid 或 notice_id 二选一） | group_id |  |
| `_get_friend_dress` | — | 获取指定 QQ 号正在使用的个性装扮（挂件/名片/来电/输入状态等） | — | 是 |
| `_get_group_notice` | — | 获取群公告 | group_id | 是 |
| `_get_model_show` | — | 获取机型展示（兼容 mock） | — | 是 |
| `_mark_all_as_read` | — | 标记全部已读 | — |  |
| `_send_group_notice` | — | 发送群公告（支持置顶、弹窗、新成员、群昵称引导与确认） | group_id |  |
| `_set_model_show` | — | 设置机型展示（占位） | — |  |
| `.get_word_slices` | — | 分词（未实现） | — | 是 |
| `add_custom_face` | — | 添加收藏表情 | — |  |
| `bot_exit` | — | 退出机器人 | — |  |
| `cancel_group_todo` | — | 取消群待办 | group_id |  |
| `check_url_safely` | — | 检查链接安全性 | — | 是 |
| `clean_cache` | — | 清理缓存 | — |  |
| `click_inline_keyboard_button` | — | 点击内联键盘按钮 | group_id |  |
| `complete_group_todo` | — | 完成群待办 | group_id |  |
| `create_collection` | — | 创建收藏（未实现） | — |  |
| `create_flash_task` | — | 创建闪传任务 | — |  |
| `delete_custom_face` | — | 删除收藏表情 | — |  |
| `delete_essence_msg` | — | 移除精华消息 | — |  |
| `delete_flash_file` | — | 删除闪传文件 | — |  |
| `delete_group_folder` | — | 删除群文件夹 | group_id |  |
| `download_file` | — | 下载文件（url 或 base64）到 data/downloads | — |  |
| `download_fileset` | — | 解析闪传文件下载直链（不下载，由调用方实现下载） | — |  |
| `fetch_custom_face` | — | 获取自定义表情 | — | 是 |
| `fetch_custom_face_detail` | — | 获取自定义表情详情 | — | 是 |
| `fetch_emoji_like` | — | 获取表情回应用户（NapCat 分页） | — | 是 |
| `fetch_ptt_text` | `get_ptt_text` `get_record_text` | 获取语音转文字结果 | — | 是 |
| `forward_friend_single_msg` | — | 转发单条消息给好友 | — |  |
| `forward_group_single_msg` | — | 转发单条消息到群 | — |  |
| `friend_poke` | — | 好友拍一拍 | — |  |
| `get_ai_characters` | — | 获取 AI 语音角色 | group_id | 是 |
| `get_ai_record` | — | 生成 AI 语音 | group_id |  |
| `get_clientkey` | — | 获取 clientkey | — | 是 |
| `get_collection_list` | — | 获取收藏列表 | — | 是 |
| `get_cookies` | — | 获取 Cookies | — | 是 |
| `get_credentials` | — | 获取凭证 | — | 是 |
| `get_csrf_token` | — | 获取 CSRF 令牌 | — | 是 |
| `get_doubt_friends_add_request` | — | 获取可疑好友申请 | — | 是 |
| `get_emoji_likes` | — | 获取表情回应用户 | — | 是 |
| `get_essence_msg_list` | — | 获取精华消息列表 | group_id | 是 |
| `get_file` | — | 获取文件信息（仅图片/语音缓存；群文件请用 get_group_file_url） | — | 是 |
| `get_fileset_id` | — | 从 QQ 闪传分享码或官方分享链接获取 fileset_id | — | 是 |
| `get_fileset_info` | — | 获取文件集信息 | — |  |
| `get_flash_file_list` | — | 获取闪传文件列表 | — |  |
| `get_flash_file_url` | — | 获取闪传文件链接 | — |  |
| `get_forward_msg` | — | 获取合并转发消息（id 或 message_id） | — | 是 |
| `get_friend_msg_history` | — | 获取好友消息历史（无锚点时从服务器获取最新双向记录） | — | 是 |
| `get_friends_with_category` | — | 获取分组好友列表 | — | 是 |
| `get_group_at_all_remain` | — | 获取群 @全体成员 剩余次数 | group_id | 是 |
| `get_group_detail_info` | — | 获取群详细信息 | — | 是 |
| `get_group_file_system_info` | — | 获取群文件系统信息 | group_id | 是 |
| `get_group_ignore_add_request` | — | 获取被忽略的入群请求（NapCat） | — | 是 |
| `get_group_ignored_notifies` | — | 获取被过滤的入群请求 | — | 是 |
| `get_group_info_ex` | — | 获取群信息（扩展） | — | 是 |
| `get_group_msg_history` | — | 获取群消息历史 | group_id | 是 |
| `get_group_shut_list` | — | 获取群禁言列表 | group_id | 是 |
| `get_group_signed_list` | — | 获取群今日打卡列表 | group_id | 是 |
| `get_group_todo_list` | — | 获取群待办列表 | group_id | 是 |
| `get_image` | — | 获取图片信息 | — | 是 |
| `get_mini_app_ark` | — | 获取小程序卡片 ark | — | 是 |
| `get_msg_emoji_likes` | — | 获取一条消息的全部表情回应 | — | 是 |
| `get_online_clients` | — | 获取在线客户端 | — | 是 |
| `get_profile_like` | — | 获取资料点赞 | — | 是 |
| `get_recent_contact` | — | 获取最近会话（占位） | — | 是 |
| `get_record` | — | 获取语音信息；传 out_format 则服务端转码并附带 base64 | — | 是 |
| `get_rkey` | `nc_get_rkey` | 获取下载 rkey | — | 是 |
| `get_rkey_server` | — | 获取 rkey 服务器信息 | — | 是 |
| `get_share_link` | — | 获取文件分享链接 | — |  |
| `get_unidirectional_friend_list` | — | 获取单向好友列表 | — | 是 |
| `group_poke` | — | 群拍一拍 | group_id user_id |  |
| `list_filesets` | — | 列出当前账号的所有闪传文件集 | — |  |
| `mark_group_msg_as_read` | — | 标记群消息已读 | — |  |
| `mark_msg_as_read` | — | 标记消息已读（群聊/私聊自动路由） | — |  |
| `mark_private_msg_as_read` | — | 标记私聊消息已读 | — |  |
| `modify_custom_face` | — | 修改收藏表情备注 | — |  |
| `move_custom_face_to_front` | — | 收藏表情移到最前 | — |  |
| `nc_get_packet_status` | — | 获取 packet 状态（占位） | — | 是 |
| `nc_get_user_status` | — | 获取用户在线/扩展状态 | — | 是 |
| `ocr_image` | `.ocr_image` | OCR 图片（服务端，需图片 URL 或已缓存的图片 file_id） | — | 是 |
| `rename_flash_file` | — | 重命名闪传文件 | — |  |
| `request_decrypt_key` | — | 请求数据库解密密钥 | — |  |
| `send_ark_share` | — | 分享用户/群 Ark 卡片（NapCat 标准名） | — | 是 |
| `send_flash_msg` | — | 发送闪传消息（私聊或群聊，引用 fileset_id 让对端下载） | — |  |
| `send_forward_msg` | — | 发送合并转发（按 message_type/群号自动路由） | — |  |
| `send_group_ai_record` | — | 发送 AI 语音到群 | group_id |  |
| `send_group_ark_share` | — | 分享群 Ark 卡片（NapCat 标准名） | — | 是 |
| `send_group_forward_msg` | — | 发送群合并转发 | group_id |  |
| `send_like` | — | 点赞 | — |  |
| `send_packet` | `.send_packet` | 发送原始 SSO 包（cmd + hex data） | — |  |
| `send_poke` | — | 拍一拍（群聊/私聊自动路由） | — |  |
| `send_private_forward_msg` | — | 发送私聊合并转发 | — |  |
| `send_tuwen_ark` | — | 发送图文 Ark 卡片（私聊/群聊） | — |  |
| `set_diy_online_status` | — | 设置自定义在线状态 | — |  |
| `set_doubt_friends_add_request` | — | 处理可疑好友申请 | — |  |
| `set_essence_msg` | — | 设置精华消息 | — |  |
| `set_friend_remark` | — | 设置好友备注 | — |  |
| `set_friends_category` | — | 移动好友到指定分组 | — |  |
| `set_group_reaction` | — | 群聊表情回应 | — |  |
| `set_group_remark` | — | 设置群备注 | — |  |
| `set_group_robot_add_option` | — | 设置群机器人加群选项 | group_id |  |
| `set_group_sign` | `send_group_sign` | 群签到 | group_id |  |
| `set_group_todo` | — | 设置群待办 | group_id |  |
| `set_input_status` | — | 设置输入状态 | — |  |
| `set_msg_emoji_like` | — | 设置消息表情回应 | — |  |
| `set_online_status` | — | 设置在线状态 | — |  |
| `set_qq_avatar` | — | 设置 QQ 头像 | — |  |
| `set_qq_profile` | — | 设置 QQ 资料 | — |  |
| `set_restart` | — | 重启（不支持） | — |  |
| `set_self_longnick` | — | 设置个性签名（longNick/long_nick，严格 string） | — |  |
| `share_group_ex` | — | 分享群 Ark 卡片 | — | 是 |
| `share_peer` | — | 分享用户/群 Ark 卡片 | — | 是 |
| `trans_group_file` | — | 转存群文件 | — |  |
| `translate_en2zh` | — | 英译中 | — | 是 |
| `upload_forward_msg` | — | 上传转发消息 | — |  |
| `upload_foward_msg` | — | 上传转发消息（别名拼写） | — |  |

### 好友与陌生人（friend.ts，3 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `delete_friend` | — | 删除好友 | — |  |
| `get_friend_list` | — | 获取好友列表 | — | 是 |
| `get_stranger_info` | — | 获取陌生人信息 | — | 是 |

### 群管理（禁言 / 踢人 / 名片 / 头衔）（group-admin.ts，21 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `add_group_tag` | — | 向某个群分类添加资料标签 | — |  |
| `delete_group_tag` | — | 从某个群分类移除资料标签 | — |  |
| `get_group_admin_settings` | — | 获取群管理设置的当前值 | group_id | 是 |
| `get_group_tags` | — | 读取某个群分类下的资料标签 | — | 是 |
| `set_group_add_option` | — | 设置加群选项 | group_id |  |
| `set_group_admin` | — | 设置/取消管理员 | group_id user_id |  |
| `set_group_anonymous` | — | 匿名开关（未实现，返回 ok） | — |  |
| `set_group_anonymous_ban` | — | 匿名禁言（未实现，返回 ok） | — |  |
| `set_group_ban` | — | 禁言群成员（duration=0 解除） | group_id user_id |  |
| `set_group_card` | — | 设置群名片（空字符串清除） | group_id user_id |  |
| `set_group_kick` | — | 踢出群成员 | group_id user_id |  |
| `set_group_kick_members` | — | 批量踢出群成员 | group_id |  |
| `set_group_leave` | — | 退群 | group_id |  |
| `set_group_member_invite_policy` | — | 设置群成员邀请策略 | group_id |  |
| `set_group_member_permissions` | — | 设置群成员权限（仅群主可改） | group_id |  |
| `set_group_name` | — | 设置群名 | group_id |  |
| `set_group_new_member_history_visibility` | — | 设置新成员是否可查看历史消息 | group_id |  |
| `set_group_portrait` | — | 设置群头像 | group_id |  |
| `set_group_search` | — | 设置群被搜索方式（群指纹 / 群号搜索开关） | group_id |  |
| `set_group_special_title` | — | 设置群头衔 | group_id user_id |  |
| `set_group_whole_ban` | — | 全员禁言开关 | group_id |  |

### 群相册（group-album.ts，9 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `cancel_group_album_media_like` | — | — | group_id |  |
| `del_group_album_media` | — | 删除群相册图片或视频 | group_id |  |
| `do_group_album_comment` | — | — | group_id |  |
| `get_group_album_list` | — | — | group_id | 是 |
| `get_group_album_media_list` | — | — | group_id | 是 |
| `get_qun_album_list` | — | — | group_id | 是 |
| `set_group_album_media_like` | — | — | group_id |  |
| `upload_image_to_qun_album` | — | — | group_id |  |
| `upload_video_to_qun_album` | — | 上传视频到群相册 | group_id |  |

### 群文件与群相册（group-file.ts，12 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `create_group_file_folder` | — | 创建群文件夹 | group_id |  |
| `delete_group_file` | — | 删除群文件 | group_id |  |
| `delete_group_file_folder` | — | 删除群文件夹 | group_id |  |
| `get_group_file_url` | — | 获取群文件下载链接 | group_id | 是 |
| `get_group_files_by_folder` | — | 获取群子目录文件列表 | group_id | 是 |
| `get_group_root_files` | — | 获取群根目录文件列表 | group_id | 是 |
| `get_private_file_url` | — | 获取私聊文件下载链接 | — | 是 |
| `move_group_file` | — | 移动群文件 | group_id |  |
| `rename_group_file` | — | 重命名群文件 | group_id |  |
| `rename_group_file_folder` | — | 重命名群文件夹 | group_id |  |
| `upload_group_file` | — | 上传群文件 | group_id |  |
| `upload_private_file` | — | 上传私聊文件 | — |  |

### group-info（group-info.ts，7 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `get_group_honor_info` | — | 获取群荣誉信息 | group_id | 是 |
| `get_group_info` | — | 获取群信息 | group_id | 是 |
| `get_group_list` | — | 获取群列表 | — | 是 |
| `get_group_member_info` | — | 获取群成员信息 | group_id user_id | 是 |
| `get_group_member_list` | — | 获取群成员列表 | group_id | 是 |
| `get_group_share_link` | — | 获取群分享链接 | group_id | 是 |
| `get_group_system_msg` | — | 获取群系统消息 | — | 是 |

### 信息（账号 / 状态 / 能力查询）（info.ts，5 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `can_send_image` | — | — | — | 是 |
| `can_send_record` | — | — | — | 是 |
| `get_login_info` | — | — | — | 是 |
| `get_status` | — | — | — | 是 |
| `get_version_info` | — | — | — | 是 |

### 消息（发送 / 撤回 / 获取）（message.ts，6 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `delete_msg` | — | 撤回消息 | — |  |
| `get_msg` | — | 获取消息 | — | 是 |
| `send_custom_face` | — | 发送账号收藏表情（emoji_id 或 MD5），保留表情显示样式 | — |  |
| `send_group_msg` | — | 发送群消息 | group_id |  |
| `send_msg` | — | 发送消息（按 message_type/群号 自动路由群聊或私聊） | — |  |
| `send_private_msg` | — | 发送私聊消息 | — |  |

### QQ 空间（qzone.ts，10 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `comment_qzone` | — | 评论一条说说（QQ 空间，支持纯文字或带图；传 images 自动上传） | — |  |
| `delete_qzone_msg` | — | 删除一条说说（QQ 空间，按 tid） | — |  |
| `get_qzone_feeds` | — | 获取 QQ 空间好友动态（feed）；page_num 仅首页可靠，深翻页需时间游标（暂未实现） | — | 是 |
| `get_qzone_msg_detail` | — | 获取 QQ 空间说说详情与一页评论（含服务端内联回复，需有访问权限） | — | 是 |
| `get_qzone_msg_list` | — | 获取 QQ 空间说说列表（默认机器人自己的空间） | — | 是 |
| `like_qzone` | — | 给一条说说点赞（QQ 空间） | — |  |
| `send_qzone_msg` | — | 发表说说（QQ 空间，支持纯文字或带图；传 images 自动上传；可设置查看权限） | — |  |
| `set_qzone_ban` | — | 拉黑或解除拉黑某人（修改机器人自身 QQ 空间黑名单；enable=true 拉黑，false 解除） | — |  |
| `set_qzone_msg_right` | — | 修改一条已发说说的查看权限（QQ 空间，按 tid） | — |  |
| `unlike_qzone` | — | 取消对一条说说的点赞（QQ 空间；取消赞端点待真机核实） | — |  |

### 请求处理（加好友 / 加群）（request.ts，2 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `set_friend_add_request` | — | 处理好友添加请求 | — |  |
| `set_group_add_request` | — | 处理加群请求 | — |  |

### 流式下载（stream-download.ts，4 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `download_file_image_stream` | — | 以流式方式下载图片(缓存图片 id / URL / stream 目录本地文件) | — |  |
| `download_file_record_stream` | — | 以流式方式下载语音(缓存语音 id / URL / stream 目录本地文件) | — |  |
| `download_file_stream` | — | 以流式方式下载文件(stream 目录本地文件 / URL / 缓存媒体) | — |  |
| `test_download_stream` | — | 测试下载流(推送 10 个数据帧,验证流式传输,不触达 QQ) | — |  |

### 流式上传（stream-file.ts，2 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `clean_stream_temp_file` | — | 清理流式传输临时文件(仅清理 stream 上传/下载目录) | — |  |
| `upload_file_stream` | — | 以流式分块方式上传文件到机器人本地(返回可用于发送的本地路径) | — |  |

### 系统表情（system-face.ts，4 个）

| 接口 | 别名 | 说明 | 预置参数 | 只读 |
| --- | --- | --- | --- | --- |
| `fetch_face_entity` | — | 按编号查询 QQ 系统表情 | — | 是 |
| `fetch_super_face_id` | — | 判断 QQ 系统表情是否使用超级表情格式 | — | 是 |
| `fetch_sys_faces` | — | 获取 QQ 系统表情目录 | — | 是 |
| `search_sys_faces` | — | 搜索 QQ 系统表情 | — | 是 |

