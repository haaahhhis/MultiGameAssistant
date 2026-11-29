/**
 * How agents update scripts (the 脚本 and 干预 roles): official channels only.
 * Code pulled by hand (git, a source download, files copied over) has broken
 * scripts — their updater's own records no longer matched (ok-ww's pyappify).
 */
export const UPDATE_RULE = '更新脚本只走官方渠道：先用 script_update（Mirror酱 或官方发布包，配置会接上）；它没有更新来源或失败时，用脚本自己的更新功能（它的更新程序、启动器或设置里的「检查更新」）。不要用 git clone / pull / checkout 拉代码，不要自己下载源码或手动解压覆盖文件——除非没有任何官方渠道，并且用户同意。'

/**
 * For every agent (助手, the role agents, their sub-agents): the app's own
 * program, data and settings are not theirs to change. One once rewrote the
 * app's source after hearing that a page lacked something; the guard refuses
 * such writes (@adg/guard), full access or not, and this says why first.
 */
export const APP_FILES_RULE = '不要改 MultiGameAssistant 自己：它的程序和源码（安装目录、源码目录）、数据和设置都不归你改，也不要在这些目录里开子 agent 去改。软件的数据有专门的工具（脚本包 pack_propose、技能 skill_save、日常 game_routine、脚本设置 script_config_set）。用户说软件哪里不对、少了什么，或者你发现了软件本身的问题：说清楚现象和你的判断，由用户决定怎么改，不要自己动手修。'
